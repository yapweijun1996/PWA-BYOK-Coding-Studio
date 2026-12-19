// Browser tests for the tool pipeline (Phase B). Results go to #result and document.title (read by scripts/headless-run.mjs).
import { Agent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { ApprovalStore } from './tools/approvals';
import { workspaceTools } from './tools/agent-adapter';
import { ToolDispatcher } from './tools/dispatcher';
import { BOUNDS, headAndTail, sliceWindow } from './tools/result-bound';
import { SpillStore } from './tools/spill-store';
import { WasmTools } from './tools/worker-client';
import type { Workspace } from './vfs/workspace';

function eq<T>(a: T, b: T, msg: string) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
function ok(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error('assertion failed: ' + msg);
}
const tests: { name: string; fn: () => Promise<void> }[] = [];
const test = (name: string, fn: () => Promise<void>) => tests.push({ name, fn });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();

// ---------- result-bound ----------
test('bounds: head and tail never split a surrogate pair', async () => {
  const text = 'a'.repeat(9) + '😀' + 'b'.repeat(9) + '😀' + 'c'.repeat(9);
  for (let head = 1; head < 20; head++) {
    for (let tail = 1; tail < 20; tail++) {
      const r = headAndTail(text, head, tail);
      ok(!/[\ud800-\udbff]$/.test(r.head) && !/^[\udc00-\udfff]/.test(r.tail), `pair split at ${head}/${tail}`);
      eq(r.head.length + r.omitted + r.tail.length, text.length, 'parts add up');
    }
  }
  eq(headAndTail('short', 10, 10), { head: 'short', tail: '', omitted: 0 }, 'small text untouched');
});

test('bounds: windows tile a text with no gap and no split pair', async () => {
  const text = ('x😀y' + 'é').repeat(30);
  let offset = 0;
  let rebuilt = '';
  for (let guard = 0; guard < 500 && offset < text.length; guard++) {
    const w = sliceWindow(text, offset, 7);
    ok(w.end > offset || w.end === text.length, 'progress');
    rebuilt += text.slice(Math.max(w.start, offset), w.end);
    offset = w.end;
  }
  eq(rebuilt, text, 'windows rebuild the text');
});

// ---------- spill store ----------
test('spill: save, read by id, purge with the session', async () => {
  const id = uuid();
  const store = new SpillStore(id);
  const text = 'line\n'.repeat(50_000);
  const locator = await store.save(text);
  ok(locator, 'saved');
  eq(await store.read(locator), text, 'round trip');
  eq(await new SpillStore(uuid()).read(locator), undefined, 'another session cannot read it');
  eq(await store.read('../x'), undefined, 'path-like id refused');
  await SpillStore.purge(id);
  eq(await store.read(locator), undefined, 'purged');
});

test('spill: an invalid session id fails the save instead of throwing', async () => {
  eq(await new SpillStore('../escape').save('x'), undefined, 'save refused');
});

// ---------- dispatcher read_file ----------
function stubWorkspace(files: Record<string, string>): Workspace {
  return {
    id: 'ws', revision: 1, refresh: async () => undefined,
    readText: async (p: string) => { if (!(p in files)) throw new Error('missing'); return { text: files[p]!, hash: 'h', revision: 1 }; },
  } as unknown as Workspace;
}
const dispatcherFor = (files: Record<string, string>) =>
  new ToolDispatcher(stubWorkspace(files), new ApprovalStore(), { grep: async () => ({ matches: [], truncated: false, files_matched: 0, files_searched: 0 }) });

test('read_file: a large file returns head, tail and an offset to continue; windows read the rest exactly', async () => {
  const text = Array.from({ length: 20_000 }, (_, i) => `row ${i}`).join('\n');
  const d = dispatcherFor({ 'big.txt': text });
  const first = await d.dispatch({ name: 'read_file', args: { path: 'big.txt' } });
  ok(first.status === 'ok', 'ok');
  const o = first.output as { content: string; tail: string; truncated: boolean; nextOffset: number; omitted: number; totalChars: number };
  ok(o.truncated && o.tail.length > 0 && o.content.length + o.tail.length <= BOUNDS.readChunk, 'bounded preview');
  eq(o.content, text.slice(0, o.nextOffset), 'head matches file');
  eq(o.tail, text.slice(o.nextOffset + o.omitted), 'tail matches file');
  let rebuilt = '';
  let offset = 0;
  for (let guard = 0; guard < 100; guard++) {
    const r = await d.dispatch({ name: 'read_file', args: { path: 'big.txt', offset } });
    ok(r.status === 'ok', 'window ok');
    const w = r.output as { content: string; offset: number; nextOffset?: number };
    rebuilt += w.content;
    if (w.nextOffset === undefined) break;
    offset = w.nextOffset;
  }
  eq(rebuilt, text, 'paging reproduces the whole file');
  const small = await d.dispatch({ name: 'read_file', args: { path: 'big.txt', max_chars: 5 } });
  ok(small.status === 'ok' && (small.output as { content: string }).content === 'row 0', 'max_chars window');
});

// ---------- adapter ----------
const never = async () => true;
function adapter(files: Record<string, string>, spill?: SpillStore, search?: () => unknown) {
  const d = dispatcherFor(files);
  if (search) (d as unknown as { dispatch: unknown }).dispatch = async () => ({ status: 'ok', output: search() });
  return workspaceTools(d, stubWorkspace(files), new WasmTools(), never, undefined, spill);
}
const run = (tools: AgentTool[], name: string, args: unknown) => tools.find((t) => t.name === name)!.execute('c', args as never, undefined);
const textOf = (r: { content: { type: string; text?: string }[] }) => (r.content[0] as { text: string }).text;

test('adapter: read tools run in parallel, mutating tools in order', async () => {
  const modes = Object.fromEntries(adapter({}).map((t) => [t.name, t.executionMode]));
  eq(modes, {
    read_dir: 'parallel', read_file: 'parallel', read_spill: 'parallel', search_text: 'parallel',
    write_file: 'sequential', delete_file: 'sequential', move_file: 'sequential', propose_patch: 'sequential',
  }, 'execution modes');
});

test('adapter: an oversized result is spilled with head, tail and a locator, and readable by offset', async () => {
  const sid = uuid();
  const spill = new SpillStore(sid);
  const big = { matches: Array.from({ length: 6000 }, (_, i) => ({ path: 'a', line: i, text: 'match number ' + i })) };
  const tools = adapter({}, spill, () => big);
  const r = await run(tools, 'search_text', { pattern: 'x' });
  const body = JSON.parse(textOf(r as never)) as { truncated: boolean; head: string; tail: string; spill: { id: string; nextOffset: number }; totalChars: number };
  const full = JSON.stringify(big);
  ok(body.truncated && body.totalChars === full.length, 'marked truncated');
  ok(textOf(r as never).length < 20_000, 'inline text is small');
  let rebuilt = '';
  let offset = 0;
  for (let guard = 0; guard < 100; guard++) {
    const w = JSON.parse(textOf(await run(tools, 'read_spill', { id: body.spill.id, offset }) as never)) as { content: string; nextOffset?: number };
    rebuilt += w.content;
    if (w.nextOffset === undefined) break;
    offset = w.nextOffset;
  }
  eq(rebuilt, full, 'spill pages rebuild the full result');
  const missing = await run(tools, 'read_spill', { id: uuid() });
  ok((missing as { isError?: boolean }).isError, 'unknown id is an error result');
  await SpillStore.purge(sid);
});

test('adapter: a failed spill save leaves the full result inline', async () => {
  const big = { rows: 'z'.repeat(BOUNDS.resultChars + 10) };
  const r = await run(adapter({}, new SpillStore('../bad'), () => big), 'search_text', { pattern: 'x' });
  eq(textOf(r as never), JSON.stringify(big), 'inline result');
});

// ---------- the agent loop ----------
const toolCall = (id: string, name: string) => ({ type: 'toolCall' as const, id, name, arguments: {} });
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** A model that asks for the given tool calls once, then answers with text. */
function scriptedAgent(calls: ReturnType<typeof toolCall>[], tools: AgentTool[]) {
  let round = 0;
  const agent = new Agent({
    initialState: { model: { id: 'fake', provider: 'fake', api: 'openai-completions' } as never, thinkingLevel: 'off', systemPrompt: '', messages: [], tools },
    streamFn: () => {
      const stream = createAssistantMessageEventStream();
      const content = round++ === 0 ? calls : [{ type: 'text' as const, text: 'finished' }];
      const message = { role: 'assistant' as const, content, api: 'fake', provider: 'fake', model: 'fake', usage, stopReason: round === 1 ? 'toolUse' as const : 'stop' as const, timestamp: Date.now() };
      queueMicrotask(() => stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message } as never));
      return stream;
    },
  });
  return agent;
}
function probe(name: string, mode: 'parallel' | 'sequential', log: string[], ms = 60, fail = false): AgentTool {
  return {
    name, label: name, description: name, parameters: { type: 'object', properties: {} } as never, executionMode: mode,
    async execute() {
      log.push('start ' + name);
      await sleep(ms);
      log.push('end ' + name);
      if (fail) throw new Error('tool exploded');
      return { content: [{ type: 'text', text: 'ok ' + name }], details: {} };
    },
  };
}
const lastText = (messages: AgentMessage[]) => {
  const m = messages[messages.length - 1] as { content: { text?: string }[] };
  return m.content[0]?.text;
};

test('agent: two reads in one step overlap', async () => {
  const log: string[] = [];
  const agent = scriptedAgent([toolCall('1', 'r1'), toolCall('2', 'r2')], [probe('r1', 'parallel', log), probe('r2', 'parallel', log)]);
  await agent.prompt('go');
  eq(log.slice(0, 2), ['start r1', 'start r2'], 'both started before either ended');
  eq(lastText(agent.state.messages), 'finished', 'turn finished');
});

test('agent: a write between two reads forces source order', async () => {
  const log: string[] = [];
  const agent = scriptedAgent([toolCall('1', 'r1'), toolCall('2', 'w'), toolCall('3', 'r2')],
    [probe('r1', 'parallel', log), probe('w', 'sequential', log), probe('r2', 'parallel', log)]);
  await agent.prompt('go');
  eq(log, ['start r1', 'end r1', 'start w', 'end w', 'start r2', 'end r2'], 'strict order');
});

test('agent: a tool that throws becomes an error result and the turn continues', async () => {
  const log: string[] = [];
  const agent = scriptedAgent([toolCall('1', 'boom'), toolCall('2', 'fine')], [probe('boom', 'parallel', log, 10, true), probe('fine', 'parallel', log, 10)]);
  await agent.prompt('go');
  const results = agent.state.messages.filter((m) => m.role === 'toolResult') as unknown as { isError: boolean; toolCallId: string }[];
  eq(results.map((r) => [r.toolCallId, r.isError]), [['1', true], ['2', false]], 'error then ok');
  eq(lastText(agent.state.messages), 'finished', 'model got another turn');
});

// ---------- worker ----------
test('worker: overlapping calls queue instead of failing', async () => {
  const w = new WasmTools();
  try {
    const r = await Promise.all([w.diff('a\n', 'b\n'), w.diff('x\n', 'y\nz\n'), w.diff('same', 'same')]);
    eq(r.map((d) => [d.added, d.removed]), [[1, 1], [2, 1], [0, 0]], 'all three answered in order');
  } finally {
    w.dispose();
  }
});

// ---------- runner ----------
async function main() {
  const results: { name: string; ok: boolean; error?: string }[] = [];
  for (const t of tests) {
    try {
      await t.fn();
      results.push({ name: t.name, ok: true });
    } catch (e) {
      results.push({ name: t.name, ok: false, error: String((e as Error)?.message ?? e) });
    }
  }
  const failed = results.filter((r) => !r.ok);
  return { passed: failed.length === 0, total: results.length, failed, results };
}
main().then(
  (r) => {
    document.getElementById('result')!.textContent = JSON.stringify(r, null, 2);
    document.title = r.passed ? `TOOLS PASS ${r.total}` : `TOOLS FAIL ${r.failed.length}/${r.total}`;
  },
  (e) => {
    document.getElementById('result')!.textContent = 'EXCEPTION: ' + ((e as Error)?.stack ?? e);
    document.title = 'TOOLS EXCEPTION';
  },
);
