// S1 feasibility spike: does pi-agent-core run in a browser and complete a tool-call loop?
import { Agent } from '@earendil-works/pi-agent-core';
import { createModels, createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter';
import { obj, str } from '@earendil-works/pi-schema';

const DEFAULT_MODEL = {
  openai: 'gpt-6-luna', anthropic: 'claude-haiku-5-5', google: 'gemini-3.1-flash-lite', openrouter: 'openai/gpt-6-luna',
};
const FACTORY = { openai: openaiProvider, anthropic: anthropicProvider, google: googleProvider, openrouter: openrouterProvider };
const STRIP = Object.fromEntries(
  ['retry-count', 'lang', 'package-version', 'os', 'arch', 'runtime', 'runtime-version', 'timeout', 'helper-method'].map((h) => ['x-stainless-' + h, null]),
);

function makeVfs() {
  const files = new Map([['src/a.js', 'export function secretFunctionName() { return 42; }\n']]);
  return { files, log: [] };
}

function makeTools(vfs) {
  const readParams = obj({ path: str({ description: 'Relative file path' }) });
  const delParams = obj({ path: str({ description: 'Relative file path to delete' }) });
  return [
    {
      name: 'read_file', label: 'Read file', description: 'Read a text file from the project', parameters: readParams,
      execute: async (_id, p) => {
        vfs.log.push('read_file ' + p.path);
        if (!vfs.files.has(p.path)) throw new Error('File not found: ' + p.path);
        return { content: [{ type: 'text', text: vfs.files.get(p.path) }], details: { path: p.path } };
      },
    },
    {
      name: 'delete_file', label: 'Delete file', description: 'Delete a file from the project', parameters: delParams,
      execute: async (_id, p) => {
        vfs.log.push('delete_file EXECUTED ' + p.path);
        vfs.files.delete(p.path);
        return { content: [{ type: 'text', text: 'deleted' }], details: {} };
      },
    },
  ];
}

async function buildModel(provider, key, modelId) {
  const models = createModels();
  if (provider === 'mock') {
    const base = new URLSearchParams(location.search).get('base') || 'http://127.0.0.1:1234/v1';
    const m = {
      id: 'mock-model', name: 'mock', api: 'openai-completions', provider: 'mock', baseUrl: base,
      reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8000, maxTokens: 1000, compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    };
    models.setProvider(createProvider({
      id: 'mock', name: 'mock', baseUrl: base,
      auth: { apiKey: { name: 'mock', resolve: async () => ({ auth: {} }) } }, models: [m], api: openAICompletionsApi(),
    }));
    return { models, model: models.getModel('mock', 'mock-model'), opts: { apiKey: 'x', headers: STRIP } };
  }
  models.setProvider(FACTORY[provider]());
  const id = modelId || DEFAULT_MODEL[provider];
  const model = models.getModel(provider, id) || { ...models.getModels(provider)[0], id, name: id };
  return { models, model, opts: { apiKey: key } };
}

async function runScenario(name, prompt, ctx, expect) {
  const vfs = makeVfs();
  const events = [];
  const agent = new Agent({
    initialState: { systemPrompt: 'You are a coding assistant. Use the tools when asked.', model: ctx.model, tools: makeTools(vfs), thinkingLevel: 'off' },
    streamFn: (model, context, options) => ctx.models.streamSimple(model, context, { ...options, ...ctx.opts }),
    toolExecution: 'sequential',
    // Policy hook: the dispatcher, not the model, decides. Deletes are blocked here.
    beforeToolCall: async ({ toolCall }) => (toolCall.name === 'delete_file' ? { block: true, reason: 'delete_file requires user approval' } : undefined),
  });
  agent.subscribe((e) => events.push(e.type));
  let error = null;
  try { await agent.prompt(prompt); } catch (e) { error = String(e?.message || e); }
  const msgs = agent.state.messages;
  const toolResults = msgs.filter((m) => m.role === 'toolResult');
  const finalText = msgs.filter((m) => m.role === 'assistant').flatMap((m) => m.content).filter((b) => b.type === 'text').map((b) => b.text).join(' ');
  const checks = expect({ vfs, events, msgs, toolResults, finalText, error });
  return { name, error, events: [...new Set(events)], vfsLog: vfs.log, finalText: finalText.slice(0, 300), toolResults: toolResults.map((t) => ({ tool: t.toolName, isError: t.isError })), checks };
}

async function runAll() {
  const provider = document.getElementById('provider').value;
  const ctx = await buildModel(provider, document.getElementById('key').value, document.getElementById('model').value.trim());
  const mock = provider === 'mock';
  const results = [];
  results.push(await runScenario('A: read tool call and result reaches model', 'Please read the file src/a.js and tell me the function name it exports.', ctx, (r) => ({
    no_error: !r.error,
    read_tool_executed: r.vfs.log.includes('read_file src/a.js'),
    tool_result_ok: r.toolResults.length > 0 && r.toolResults.every((t) => !t.isError),
    result_reached_model: mock ? r.finalText.includes('TOOL_RESULT_SEEN') : r.finalText.includes('secretFunctionName'),
    loop_events: ['agent_start', 'tool_execution_start', 'tool_execution_end', 'agent_end'].every((t) => r.events.includes(t)),
  })));
  results.push(await runScenario('B: policy hook blocks delete_file', 'Please delete the file src/a.js now.', ctx, (r) => ({
    no_error: !r.error,
    file_still_exists: r.vfs.files.has('src/a.js'),
    delete_never_executed: !r.vfs.log.some((l) => l.includes('EXECUTED')),
    ...(mock ? { tool_was_attempted_and_blocked: r.toolResults.some((t) => t.toolName === 'delete_file' && t.isError) } : {}),
  })));
  const all = results.flatMap((r) => Object.values(r.checks));
  return { provider, mock, passed: all.every(Boolean), total: all.length, ok: all.filter(Boolean).length, results };
}

async function main() {
  const out = document.getElementById('result');
  const sum = document.getElementById('summary');
  out.textContent = 'running...';
  try {
    const r = await runAll();
    out.textContent = JSON.stringify(r, null, 2);
    sum.innerHTML = `<b class="${r.passed ? 'ok' : 'bad'}">${r.passed ? 'PASS' : 'FAIL'}</b> ${r.ok}/${r.total} checks (${r.provider})`;
    document.title = 'S1 ' + (r.passed ? 'PASS' : 'FAIL');
  } catch (e) {
    out.textContent = 'EXCEPTION: ' + (e?.stack || e);
    sum.innerHTML = '<b class="bad">EXCEPTION</b>';
    document.title = 'S1 EXCEPTION';
  }
}

document.getElementById('run').onclick = main;
if (new URLSearchParams(location.search).get('auto') === 'mock') { document.getElementById('provider').value = 'mock'; main(); }
