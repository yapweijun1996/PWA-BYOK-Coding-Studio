// Scripted OpenAI-compatible server for tests (NOT a real model). CORS open, streams SSE.
// Behaviour: if the last message is a tool result -> answer with text that echoes that result.
// Otherwise the user text picks a deterministic workspace tool call. "slow reply" streams a prefix and then stalls.
import http from 'node:http';

const port = Number(process.env.PORT || 1234);
const chunk = (delta, finish) =>
  `data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', created: 1, model: 'mock-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

// Attempts per scenario and user text, so a trigger can fail its first requests and then answer.
const counts = new Map();
const tries = (tag, user) => { const key = tag + '|' + user; counts.set(key, (counts.get(key) ?? 0) + 1); return counts.get(key); };
const failWith = (status, message, type, headers = {}) => ({ kind: 'http', status, headers, body: { error: { message, type } } });
const textOf = (content) => (typeof content === 'string' ? content : JSON.stringify(content));

// Every kind of layout, plus what must stay inert: HTML, a script link, a relative link and a remote image.
const FORMATTED = `# Singapore

A **city-state** in *Southeast Asia* with \`5.9 million\` people & a port.
Second line, see [the source](https://example.com/sg?a=1&b=2).

## Topics

1. Geography
   - Main island
   - 63 smaller islands
     - Pulau Ubin
2. Economy

- [x] Collect facts
- [ ] Write the report

| Area | Share of GDP | Notes about the sector and its companies |
|:-----|-----:|---|
| Manufacturing | 20% | Electronics<br>Chemicals |
| Finance and insurance | 14% | Banks, funds and insurers from the whole region |

> Quoted remark.

\`\`\`js
const answer = 42; // a long line that has to scroll sideways instead of making the whole agent pane wider than the screen
if (answer < 43 && answer > 41) console.log("<b>kept as text</b>");
\`\`\`

---

<img src="https://tracker.example/x.png" onerror="window.__pwned = 1"><script>window.__pwned = 1</script>

[click me](javascript:window.__pwned=1), [a file](src/a.js) and ![a chart](https://tracker.example/chart.png)`;

function plan(messages) {
  const last = messages[messages.length - 1] || {};
  // A summary request (src/session/context.ts): hold it open when the transcript asks to hang, otherwise answer at once.
  if (messages[0]?.role === 'system' && textOf(messages[0].content).startsWith('You are a conversation summarizer')) {
    const transcript = textOf(messages[1]?.content).toLowerCase();
    if (transcript.includes('hang summary')) return { kind: 'slow', text: 'SUMMARY: ' };
    return { kind: 'text', text: 'SUMMARY: the user asked several questions and the assistant answered them.' };
  }
  if (textOf(last.content).toLowerCase().includes('format your answer')) return { kind: 'text', text: FORMATTED };
  // Too many options, then eight, then a failing and a working file step, and an answer that does not echo any tool result.
  const lastUser = messages.map((m) => m.role).lastIndexOf('user');
  if (lastUser >= 0 && textOf(messages[lastUser].content).includes('offer me many options')) {
    const topics = ['geography', 'history', 'culture', 'economy', 'tourism', 'food', 'law', 'sport', 'music'];
    const ask = (count) => ({ kind: 'tool', name: 'ask_user_question', args: { question: 'Which topic should the report cover?', options: topics.slice(0, count) } });
    const steps = [ask(9), ask(8), { kind: 'tool', name: 'read_file', args: { path: 'src/missing.js' } }, { kind: 'tool', name: 'read_dir', args: {} }];
    return steps[messages.slice(lastUser).filter((m) => m.role === 'tool').length] ?? { kind: 'text', text: 'Here is the report.' };
  }
  const compacted = messages.some((m) => textOf(m.content).includes('[Summary of earlier conversation]'));
  // One approved write, then a request that is too large until the history is compacted.
  if (!compacted && textOf(messages[lastUser]?.content).includes('write and overflow')) {
    return last.role === 'tool' ? { kind: 'overflow' } : { kind: 'tool', name: 'write_file', args: { path: 'src/kept.txt', content: 'kept\n' } };
  }
  // Two writes to approve, then an answer that stays unfinished.
  if (textOf(messages[lastUser]?.content).includes('write and keep talking')) {
    return last.role === 'tool' ? { kind: 'slow', text: 'partial ' }
      : { kind: 'tools', calls: ['live', 'next'].map((name) => ['write_file', { path: `src/${name}.txt`, content: `${name}\n` }]) };
  }
  if (last.role === 'tool') {
    const text = typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
    return { kind: 'text', text: `TOOL_RESULT_SEEN: ${text}` };
  }
  const user = [...messages].reverse().find((m) => m.role === 'user');
  const u = (typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content)).toLowerCase();
  if (u.includes('fail429 twice')) return tries('429', u) <= 2 ? failWith(429, 'Rate limit reached for requests', 'rate_limit_error', { 'retry-after': '1' }) : { kind: 'text', text: 'pong' };
  if (u.includes('fail500 once')) return tries('500', u) <= 1 ? failWith(500, 'The server had an error while processing your request', 'server_error') : { kind: 'text', text: 'pong' };
  if (u.includes('fail503 slow')) return failWith(503, 'Service temporarily unavailable', 'server_error', { 'retry-after': '20' });
  if (u.includes('fail503 always')) return failWith(503, 'Service temporarily unavailable', 'server_error');
  if (u.includes('fail401 now')) return failWith(401, 'Incorrect API key provided', 'invalid_request_error');
  if (u.includes('stall once')) return tries('stall', u) <= 1 ? { kind: 'slow', text: 'partial ' } : { kind: 'text', text: 'pong' };
  if (u.includes('empty once')) return tries('empty', u) <= 1 ? { kind: 'empty' } : { kind: 'text', text: 'pong' };
  if (u.includes('overflow always') || (u.includes('overflow please') && !compacted)) return { kind: 'overflow' };
  if (u.includes('long answer')) return { kind: 'text', text: 'word '.repeat(500) };
  if (u.includes('short answer')) return { kind: 'text', text: 'pong' };
  if (u.includes('count messages')) return { kind: 'text', text: `MESSAGE_COUNT:${messages.length}` };
  if (u.includes('slow reply')) return { kind: 'slow', text: 'partial ' };
  const big = 'abcdefghij'.repeat(8000); // 80000 chars, above the read chunk
  if (u.includes('make a todo list')) return { kind: 'tool', name: 'todo_write', args: { items: [{ content: 'Read src/a.js', status: 'completed' }, { content: 'Write the note', status: 'in_progress' }, { content: 'Run the checks', status: 'pending' }] } };
  if (u.includes('ask me a question')) return { kind: 'tool', name: 'ask_user_question', args: { question: 'Which file should I change?', options: ['src/a.js', 'src/note.txt'] } };
  if (u.includes('submit plan then write')) return { kind: 'tools', calls: [['exit_plan_mode', { plan: '# Plan\n1. Edit src/a.js' }], ['write_file', { path: 'src/sneaky.txt', content: 'should never exist\n' }]] };
  if (u.includes('submit a detailed plan')) return { kind: 'tool', name: 'exit_plan_mode', args: { plan: FORMATTED } };
  if (u.includes('submit the plan')) return { kind: 'tool', name: 'exit_plan_mode', args: { plan: '# Plan\n1. Edit src/a.js\n2. Verify' } };
  if (u.includes('parallel reads')) return { kind: 'tools', calls: [['read_file', { path: 'src/a.js' }], ['read_dir', {}], ['search_text', { pattern: 'answer', literal: true }]] };
  if (u.includes('reads around a write')) return { kind: 'tools', calls: [['read_file', { path: 'src/a.js' }], ['write_file', { path: 'src/order.txt', content: 'ordered\n' }], ['read_file', { path: 'src/order.txt' }]] };
  const long = (...changed) => Array.from({ length: 80 }, (_, i) => `// line ${i + 1}${changed.includes(i + 1) ? ' changed' : ''}\n`).join('');
  if (u.includes('create long file')) return { kind: 'tool', name: 'write_file', args: { path: 'src/long.js', content: long() } };
  if (u.includes('change line 60')) return { kind: 'tool', name: 'write_file', args: { path: 'src/long.js', content: long(60) } };
  if (u.includes('change two lines')) return { kind: 'tools', calls: [long(20, 60), long(20, 60, 70)].map((content) => ['write_file', { path: 'src/long.js', content }]) };
  if (u.includes('create big file')) return { kind: 'tool', name: 'write_file', args: { path: 'src/big.txt', content: big } };
  if (u.includes('rewrite the big file')) return { kind: 'tool', name: 'write_file', args: { path: 'src/big.txt', content: `${big}!` } };
  if (u.includes('read big file window')) return { kind: 'tool', name: 'read_file', args: { path: 'src/big.txt', offset: 70000, max_chars: 20000 } };
  if (u.includes('read big file')) return { kind: 'tool', name: 'read_file', args: { path: 'src/big.txt' } };
  if (u.includes('list the files')) return { kind: 'tool', name: 'read_dir', args: {} };
  if (u.includes('search for the text')) return { kind: 'tool', name: 'search_text', args: { pattern: 'answer', literal: true } };
  if (u.includes('create src/note.txt')) return { kind: 'tool', name: 'write_file', args: { path: 'src/note.txt', content: 'Reviewed.\n' } };
  if (u.includes('edit src/a.js')) return { kind: 'tool', name: 'write_file', args: { path: 'src/a.js', content: 'export const answer = 43;\n' } };
  if (u.includes('change the answer and update the note')) {
    return {
      kind: 'tool', name: 'propose_patch',
      args: {
        operations: [
          { type: 'put', path: 'src/a.js', content: 'export const answer = 44;\n' },
          { type: 'put', path: 'src/note.txt', content: 'Batch answer recorded.\n' },
        ],
      },
    };
  }
  if (u.includes('move src/a.js')) return { kind: 'tool', name: 'move_file', args: { from: 'src/a.js', to: 'src/answer.js' } };
  if (u.includes('delete it and write a note')) return { kind: 'tools', calls: [['delete_file', { path: 'src/a.js' }], ['write_file', { path: 'src/gone.txt', content: 'Removed.\n' }]] };
  if (u.includes('delete')) return { kind: 'tool', name: 'delete_file', args: { path: 'src/a.js' } };
  if (u.includes('read')) return { kind: 'tool', name: 'read_file', args: { path: 'src/a.js' } };
  return { kind: 'text', text: 'pong' };
}

http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  // Browsers hide other response headers from scripts unless the server exposes them (a real provider may not).
  res.setHeader('Access-Control-Expose-Headers', 'retry-after, retry-after-ms');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.url.endsWith('/models')) {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const p = plan(JSON.parse(body).messages || []);
    if (p.kind === 'http') {
      res.writeHead(p.status, { 'content-type': 'application/json', ...p.headers });
      return res.end(JSON.stringify(p.body));
    }
    if (p.kind === 'empty') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk({ role: 'assistant', content: '' }, null));
      res.write(chunk({}, 'stop'));
      return res.end('data: [DONE]\n\n');
    }
    if (p.kind === 'overflow') {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: "This model's maximum context length is 8000 tokens.", type: 'invalid_request_error', code: 'context_length_exceeded' } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chunk({ role: 'assistant', content: '' }, null));
    if (p.kind === 'slow') {
      // Streams a prefix, then holds the response open until the client goes away (reload and abort tests).
      res.write(chunk({ content: p.text }, null));
      const timer = setTimeout(() => { res.write(chunk({ content: 'done' }, null)); res.write(chunk({}, 'stop')); res.end('data: [DONE]\n\n'); }, 60000);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    if (p.kind === 'tool' || p.kind === 'tools') {
      const calls = p.kind === 'tool' ? [[p.name, p.args]] : p.calls;
      // One tool call keeps the id call_1 (older tests rely on it); several get call_1, call_2, ...
      calls.forEach(([name, args], index) => {
        res.write(chunk({ tool_calls: [{ index, id: `call_${index + 1}`, type: 'function', function: { name, arguments: '' } }] }, null));
        const json = JSON.stringify(args);
        res.write(chunk({ tool_calls: [{ index, function: { arguments: json.slice(0, 8) } }] }, null));
        res.write(chunk({ tool_calls: [{ index, function: { arguments: json.slice(8) } }] }, null));
      });
      res.write(chunk({}, 'tool_calls'));
    } else {
      res.write(chunk({ content: p.text }, null));
      res.write(chunk({}, 'stop'));
    }
    res.end('data: [DONE]\n\n');
  });
}).listen(port, '127.0.0.1', () => console.log(`mock LLM on ${port}`));
