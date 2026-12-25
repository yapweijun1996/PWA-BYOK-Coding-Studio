/// <reference types="vite/client" />
// Browser tests for the tool pipeline (Phase B). Results go to #result and document.title (read by scripts/headless-run.mjs).
import { Agent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { ApprovalStore } from './tools/approvals';
import { workspaceTools } from './tools/agent-adapter';
import { firstChangedLine } from './tools/diff-view';
import { ToolDispatcher } from './tools/dispatcher';
import { BOUNDS, headAndTail, sliceWindow } from './tools/result-bound';
import { SpillStore } from './tools/spill-store';
import { WasmTools } from './tools/worker-client';
import { Combobox } from './ui/combobox';
import { layoutPanes, PANE_STORAGE_KEY, readPaneWidths, savePaneWidths } from './ui/pane-resize';
import { initTheme, readTheme, THEME_STORAGE_KEY } from './ui/theme';
import workspaceCss from './agent-workspace.css?raw';
import workspaceHtml from '../agent-workspace.html?raw';
import { KeyStore } from './llm/key-store';
import { Credentials } from './llm/credentials';
import { matchesPick, openWorkspace, selectionPrompt } from './agent/workspace-target';
import { catalogModelIds, CUSTOM_LIMITS, isKnownModel, loadEndpoints, loadModels, modelChoices, modelFromListing, PROVIDERS, realModel, routingPayload, vendorOf } from './llm/providers';
import { classifyFailure, retryAfterMs } from './llm/failure';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { buildSystemPrompt, promptSections } from './agent/prompt';
import { interactiveTools, MAX_OPTIONS, type AskAnswer, type AskSpec } from './agent/agent-tools';
import { createInteraction } from './agent/interaction';
import { latestTodos, parseTodos } from './agent/todo';
import { answerText, changesItem, outputItems, renderOutput } from './ui/agent-output';
import { sha256Hex } from './vfs/hash';
import { changedFiles, earlierContent, editDiffs, EMPTY_HASH } from './ui/changed-files';
import { closeFence, plainText, updateMarkdown } from './ui/markdown';
import { searchText, transcriptMarkdown } from './ui/transcript';
import { highlightBlock } from './tools/code-highlight';
import { agentPathAllowed } from './agent/path-policy';
import { modelSummarizer } from './session/context';
import { IdbStore, MemoryStore } from './vfs/store';
import { Workspace } from './vfs/workspace';
import { exportZip } from './vfs/zip';
import { normalizePath } from './vfs/path';
import { VfsError } from './vfs/errors';
import { DICTIONARIES, errorText, locale, matchLocale, readPreference, LANGUAGE_STORAGE_KEY, t, type Key, type Message } from './i18n';
import type { LogEvent } from './session/types';
import shellSource from './app/Shell.tsx?raw';
import { applyUpdate, autoBlocker, planUpdate, readPlace, type Busy } from './pwa/updates';

// Key order is not part of JSON equality: the Rust engine writes object keys sorted.
const canonical = (value: unknown) => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0)) : v);
function eq<T>(a: T, b: T, msg: string) {
  if (canonical(a) !== canonical(b)) throw new Error(`${msg}: expected ${canonical(b)}, got ${canonical(a)}`);
}
function ok(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error('assertion failed: ' + msg);
}
const tests: { name: string; fn: () => Promise<void> }[] = [];
const test = (name: string, fn: () => Promise<void>) => tests.push({ name, fn });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();

// ---------- result-bound ----------
test('credentials: failed writes and removals stay visible and retryable', async () => {
  const keys = new Credentials();
  let fail = true;
  const write = async () => { if (fail) throw new Error('transaction aborted'); };
  keys.initialize({ save: write, forgetAll: write });
  const entry = { key: 'example-secret', model: 'm' };
  await keys.remember('provider', entry);
  ok(keys.status().includes('failed') && !keys.status().includes(entry.key), 'save error without secret');
  ok(!(await keys.forgetAll()) && keys.canForget && keys.entries.has('provider'), 'delete failure preserves retry');
  ok(keys.status().includes('Could not remove'), 'no false deletion success');
  fail = false;
  ok(await keys.forgetAll(), 'deletion retried');
  ok(!keys.canForget && !keys.entries.size && keys.status().includes('removed'), 'confirmed deletion');
  const memory = new Credentials();
  await memory.remember('provider', entry);
  ok(memory.status().includes('tab only'), 'no device claim');
  await memory.forgetAll();
  ok(memory.status().includes('not verified'), 'memory-only removal');
});

test('workspace: a missing backend cannot silently seed a replacement', async () => {
  const id = 'binding-' + crypto.randomUUID();
  const db = await IdbStore.open(id);
  try {
    await Workspace.open(db, { workspaceId: id });
    localStorage.setItem(`studio-backend:${id}`, 'opfs');
    let failure = '';
    try { await openWorkspace(id); } catch (error) { failure = String(error); }
    ok(failure.includes('previous workspace storage backend'), 'switch blocked');
    eq((await Workspace.open(db, { workspaceId: id })).revision, 0, 'no replacement seed');
  } finally {
    localStorage.removeItem(`studio-backend:${id}`);
    await db.destroy();
  }
});

test('pick: only the active workspace and exact saved revision can prepare a request', async () => {
  const workspace = await Workspace.open(new MemoryStore(), { workspaceId: 'agent' });
  const copy = await Workspace.open(new MemoryStore(), { workspaceId: 'copy' });
  const target = { workspace, kind: 'idb' as const };
  const pick = { workspaceId: workspace.id, revision: 0, path: 'index.html', line: 5, tag: 'button', classes: 'cta', same: 2, scope: 'one' as const, rule: '.cta', ruleMatches: 2 };
  ok(matchesPick(target, workspace, pick), 'active selection');
  ok(!matchesPick(target, copy, pick) && !matchesPick(target, workspace, { ...pick, workspaceId: copy.id }), 'wrong view or id');
  const prompt = selectionPrompt(pick);
  ok(prompt.includes('index.html at line 5') && prompt.includes('this element only') && prompt.includes('.cta matches 2'), 'scope and rule');
  await workspace.writeFile('index.html', new Uint8Array([1]));
  ok(!matchesPick(target, workspace, pick), 'stale selection');
});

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

// ---------- failure mapper and retry decision ----------
const answer = (over: Record<string, unknown>) => ({
  role: 'assistant', content: [{ type: 'text', text: 'hi' }], api: 'x', provider: 'openai', model: 'm', usage, stopReason: 'stop', timestamp: 1, ...over,
}) as unknown as AssistantMessage;
const failed = (errorMessage: string, status?: number, headers: Record<string, string> = {}) =>
  classifyFailure(answer({ stopReason: 'error', errorMessage, content: [] }), status ? { response: { status, headers } } : {});

test('failure: provider answers map to codes, never routed on text alone', async () => {
  eq(failed('429 Rate limit reached', 429)?.code, 'RATE_LIMITED', '429');
  eq(failed('429 You exceeded your current quota, check billing: insufficient_quota', 429)?.code, 'QUOTA', 'quota is not a throttle');
  eq(failed('503 Service temporarily unavailable', 503)?.code, 'SERVER_ERROR', '503');
  eq(failed('401 Incorrect API key', 401)?.code, 'AUTH', '401');
  eq(failed('400 Bad request', 400)?.code, 'BAD_REQUEST', '400');
  eq(failed("400 This model's maximum context length is 8000 tokens", 400)?.code, 'CONTEXT_WINDOW_EXCEEDED', 'overflow wins over 400');
  eq(failed('Failed to fetch')?.code, 'NETWORK', 'no response at all');
  eq(failed('something odd')?.code, 'UNKNOWN', 'unknown');
  eq(classifyFailure(answer({}))?.code, undefined, 'a normal answer is not a failure');
  eq(classifyFailure(answer({ content: [{ type: 'text', text: '  ' }] }))?.code, 'EMPTY_RESPONSE', 'blank answer');
  eq(classifyFailure(answer({ content: [{ type: 'toolCall', id: 'c', name: 'read_file', arguments: {} }], stopReason: 'toolUse' }))?.code, undefined, 'a tool call is an answer');
  eq(classifyFailure(answer({ stopReason: 'aborted', content: [] }), { idleTimeout: true })?.code, 'TIMEOUT', 'watchdog abort');
  eq(classifyFailure(answer({ stopReason: 'aborted', content: [] }), { idleTimeout: true, userStopped: true })?.code, 'ABORTED', 'Stop wins');
});

test('failure: retry-after is read from seconds, milliseconds and dates', async () => {
  eq(retryAfterMs({ 'retry-after': '7' }), 7000, 'seconds');
  eq(retryAfterMs({ 'Retry-After-Ms': '250' }), 250, 'milliseconds, any case');
  eq(retryAfterMs({ 'retry-after': 'Thu, 01 Jan 1970 00:00:10 GMT' }, 4000), 6000, 'http date');
  eq(retryAfterMs({}), undefined, 'absent');
  eq(failed('429 slow down', 429, { 'retry-after': '3' })?.retryAfterMs, 3000, 'carried on the failure');
});

test('retry decision (WASM): backoff, provider wait, caps', async () => {
  const w = new WasmTools();
  try {
    eq(await w.retryDecision({ code: 'SERVER_ERROR', attempt: 2 }), { ok: true, retry: true, delayMs: 4000, reason: 'RETRY' }, 'third retry');
    eq(await w.retryDecision({ code: 'SERVER_ERROR', attempt: 3 }), { ok: true, retry: false, delayMs: 0, reason: 'RETRIES_EXHAUSTED' }, 'exhausted');
    eq(await w.retryDecision({ code: 'RATE_LIMITED', attempt: 0, retryAfterMs: 5000 }), { ok: true, retry: true, delayMs: 5000, reason: 'RETRY' }, 'provider wait');
    eq((await w.retryDecision({ code: 'AUTH', attempt: 0 })) as { retry: boolean }, { ok: true, retry: false, delayMs: 0, reason: 'NOT_RETRYABLE' } as never, 'auth');
  } finally {
    w.dispose();
  }
});

// ---------- agent features (Phase E) ----------
test('prompt: sections are ordered and only the last one depends on the mode', async () => {
  eq(promptSections('x').map((p) => p.id), ['role', 'tools', 'mode'], 'order');
  const ask = buildSystemPrompt('Answer questions.');
  const code = buildSystemPrompt('Propose changes.');
  const head = promptSections('').slice(0, 2).map((p) => p.text).join('\n\n');
  ok(ask.startsWith(head) && code.startsWith(head), 'the head is shared, so a provider can cache it');
  ok(ask.endsWith('Answer questions.') && code.endsWith('Propose changes.'), 'the mode is last');
});

test('todo: strict parsing, one in progress, newest write wins', async () => {
  eq(parseTodos({ items: [{ content: ' a ', status: 'pending' }] }), { ok: true, items: [{ content: 'a', status: 'pending' }] }, 'trimmed');
  for (const bad of [{}, { items: 'x' }, { items: [{ content: '', status: 'pending' }] }, { items: [{ content: 'a', status: 'done' }] },
    { items: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'in_progress' }] }, { items: Array.from({ length: 21 }, () => ({ content: 'a', status: 'pending' })) }]) {
    ok(!parseTodos(bad).ok, 'rejected: ' + JSON.stringify(bad).slice(0, 40));
  }
  const write = (seq: number, content: string) => ({ seq, type: 'todo/write', time: 1, ignorable: true, data: { items: [{ content, status: 'pending' }] } }) as never;
  eq(latestTodos([write(3, 'old'), write(9, 'new')]).map((i) => i.content), ['new'], 'last write wins');
  eq(latestTodos([]), [], 'empty');
});

const names = (mode: 'ask' | 'plan' | 'code') => interactiveTools({
  mode, interaction: { ask: async () => ({ action: 'skip', text: '' }) }, onTodos: async () => undefined, onPlanDecision: () => undefined,
}).map((t) => t.name);

test('agent tools: each mode gets only its own interactive tools, all in order', async () => {
  eq(names('ask'), ['ask_user_question'], 'ask');
  eq(names('plan'), ['todo_write', 'exit_plan_mode', 'ask_user_question'], 'plan');
  eq(names('code'), ['todo_write', 'ask_user_question'], 'code');
  ok(interactiveTools({ mode: 'plan', interaction: { ask: async () => ({ action: 'skip', text: '' }) }, onTodos: async () => undefined, onPlanDecision: () => undefined })
    .every((t) => t.executionMode === 'sequential'), 'blocking tools never overlap');
});

test('agent tools: plan review outcomes and questions come back as results', async () => {
  const decisions: string[] = [];
  const specs: AskSpec[] = [];
  const build = (answer: AskAnswer) => interactiveTools({
    mode: 'plan', onTodos: async () => undefined, onPlanDecision: (d) => decisions.push(d),
    interaction: { ask: async (spec) => { specs.push(spec); return answer; } },
  });
  const call = async (tools: ReturnType<typeof build>, name: string, args: unknown) =>
    JSON.stringify((await tools.find((t) => t.name === name)!.execute('c', args as never, undefined)).content);
  ok((await call(build({ action: 'approve', text: '' }), 'exit_plan_mode', { plan: '# P' })).includes('approved'), 'approved');
  ok((await call(build({ action: 'revise', text: 'add tests' }), 'exit_plan_mode', { plan: '# P' })).includes('add tests'), 'revision text returned');
  ok((await call(build({ action: 'revise', text: '  ' }), 'exit_plan_mode', { plan: '# P' })).includes('dismissed'), 'a revision without text counts as dismissed');
  ok((await call(build({ action: 'dismiss', text: '' }), 'exit_plan_mode', { plan: '# P' })).includes('dismissed'), 'dismissed');
  eq(decisions, ['approved', 'revise', 'dismissed', 'dismissed'], 'decisions reported to the host');
  eq(specs[0]!.body, '# P', 'the plan is shown to the user');
  ok((await call(build({ action: 'option', option: 'src/a.js', text: '' }), 'ask_user_question', { question: 'Which?', options: ['src/a.js'] })).includes('src/a.js'), 'option');
  ok((await call(build({ action: 'answer', text: 'both' }), 'ask_user_question', { question: 'Which?' })).includes('both'), 'typed answer');
  ok((await call(build({ action: 'skip', text: '' }), 'ask_user_question', { question: 'Which?' })).includes('skipped'), 'skip');
  const empty = await build({ action: 'skip', text: '' }).find((t) => t.name === 'exit_plan_mode')!.execute('c', { plan: ' ' } as never, undefined);
  ok(empty.isError, 'an empty plan is refused');
});

test('agent output: tool data becomes questions and short steps', async () => {
  const usage = {} as AssistantMessage['usage'];
  const says = (content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'toolUse') =>
    ({ role: 'assistant', content, stopReason, usage, api: 'x', provider: 'x', model: 'x', timestamp: 1 }) as unknown as AgentMessage;
  const calls = (id: string, name: string, args: unknown) => says([{ type: 'toolCall', id, name, arguments: args as never }]);
  const gives = (toolCallId: string, toolName: string, text: string, isError = false) =>
    ({ role: 'toolResult', toolCallId, toolName, content: [{ type: 'text', text }], isError, timestamp: 1 }) as unknown as AgentMessage;
  const problemOf = (code?: string) => `problem ${code ?? 'unknown'}`;
  const items = outputItems([
    { role: 'user', content: 'hi', timestamp: 1 },
    calls('call_1', 'ask_user_question', { question: 'Which?', options: [] }),
    gives('call_1', 'ask_user_question', 'Validation failed for tool "ask_user_question": {"options": []}', true),
    calls('call_1', 'ask_user_question', { question: 'Which topic?' }), // some servers reuse ids; the newest call counts
    gives('call_1', 'ask_user_question', '{"answer":"sk-secret"}'),
    calls('call_1', 'ask_user_question', { question: 'More?' }),
    gives('call_1', 'ask_user_question', '{"skipped":true}'),
    calls('call_2', 'read_file', { path: 'src/a.js' }),
    gives('call_2', 'read_file', '{"code":"NOT_FOUND","message":"x"}', true),
    calls('call_3', 'move_file', { from: 7 }),
    gives('call_3', 'move_file', 'null'),
    gives('call_4', 'some_new_tool', '{"raw":1}'),
    says([{ type: 'text', text: 'half an answer' }], 'error'),
    says([{ type: 'text', text: ' \n' }, { type: 'text', text: 'Done.' }, { type: 'toolCall', id: 'call_5', name: 'read_dir', arguments: {} }], 'stop'),
  ], problemOf);
  eq(items.map((item) => item.kind), ['step', 'question', 'question', 'step', 'step', 'step', 'text'], 'kinds in order');
  const target = document.createElement('div');
  renderOutput(target, items, (text) => text.replace('sk-secret', '[redacted]'));
  const shown = [...target.querySelectorAll('p')].map((p) => p.textContent!);
  ok(shown[0]!.endsWith('problem unknown') && shown[5]!.endsWith('problem NOT_FOUND'), 'failures are short: ' + shown.join(' | '));
  ok(shown.includes('Which topic?') && shown.some((text) => text.includes('[redacted]')), 'the question and the redacted answer are shown');
  ok(!/[{}]|Validation|undefined|sk-secret|half an answer/.test(shown.join('\n')), 'no tool data: ' + shown.join(' | '));
  eq(shown.at(-1), 'Done.', 'the answer');
  renderOutput(target, [], (text) => text);
  eq(target.childNodes.length, 0, 'nothing to show leaves the box empty');
});

function renderMarkdown(source: string, target = document.createElement('div')) {
  updateMarkdown(target, source);
  return target;
}

test('markdown: each kind of layout becomes its own elements', async () => {
  const html = (source: string) => renderMarkdown(source).innerHTML;
  eq(html('a **b** *c* ~~d~~ `e < f && g`'), '<p>a <strong>b</strong> <em>c</em> <del>d</del> <code>e &lt; f &amp;&amp; g</code></p>', 'inline');
  eq(html('a < b && "c" \\* &lt;p&gt; &copy; &nosuch;'), '<p>a &lt; b &amp;&amp; "c" * &lt;p&gt; © &amp;nosuch;</p>', 'characters are neither lost nor escaped twice');
  eq(html('one\ntwo\n\nthree'), '<p>one<br>two</p><p>three</p>', 'line breaks');
  eq(html('# A\n###### B'), '<h3>A</h3><h6>B</h6>', 'headings start below those of the pane');
  eq(html('3. x\n   - y'), '<ol start="3"><li>x<ul><li>y</li></ul></li></ol>', 'nested lists and the first number');
  eq(html('- [x] a\n- [ ] b'), '<ul><li class="task">☑ a</li><li class="task">☐ b</li></ul>', 'tasks');
  eq(html('| a |\n|--:|\n| 1<br>2 |'), '<div class="agent-table"><table><thead><tr><th style="text-align: right;">a</th></tr></thead><tbody><tr><td style="text-align: right;">1<br>2</td></tr></tbody></table></div>', 'table');
  eq(html('```js\na\n\n  b < c\n```\n> q\n\n---'), '<div class="agent-code"><div class="agent-code-bar"><span>js</span><button class="compact" type="button">' + DICTIONARIES[locale]['copy.code'] + '</button></div><pre><code>a\n\n  b &lt; c</code></pre></div><blockquote><p>q</p></blockquote><hr>', 'code, quote, rule');
});

test('markdown: a search reads the words without the signs', async () => {
  for (const [source, expected] of [
    ['# A **b** *c* ~~d~~ `e*f*` \\* &lt;p&gt;', 'A b c d e*f* * <p>'], ['one\ntwo\n\nthree', 'one two three'], ['2 * 3 * 4 and snake_case_name', '2 * 3 * 4 and snake_case_name'],
    ['1. x\n   - **y**\n2. z\n\n- [x] done', 'x y z done'], ['> q\n\n---\nend', 'q end'], ['```js\nlet a = "**b**"; // _c_\n```', 'let a = "**b**"; // _c_'],
    ['[docs](https://e.co/x) <https://e.co/y> ![pic](https://e.co/z)', 'docs (https://e.co/x) https://e.co/y pic (https://e.co/z)'],
    ['| **h** | i |\n|---|---|\n| 1 | `2` |', 'h i 1 2'], ['| h |\n|---|\n| 1 | lost? |', '| h | |---| | 1 | lost? |'], ['a <b>c</b>', 'a <b>c</b>'],
  ]) eq(plainText(source!).replace(/\s+/g, ' '), expected, JSON.stringify(source));
});

test('markdown: an answer cannot run, load or link to anything unexpected', async () => {
  const hostile = [
    '<img src=x onerror=alert(1)>', 'text <img src=x onerror=alert(1)> text', '<script>alert(1)</script>', '<iframe src="https://e.co"></iframe>', '<a href="javascript:alert(1)">x</a>',
    '![x](https://e.co/leak?key=1)', '[x](javascript:alert(1))', '[x](JaVaScRiPt:alert(1))', '[x](java&#115;cript:alert(1))', '[x](data:text/html,<script>1</script>)', '[x](blob:https://e.co/1)',
    '[x](src/a.js)', '[x](//e.co/a)', '[x](#top)', '<javascript:alert(1)>', '[r]\n\n[r]: javascript:alert(1)', '&lt;img src=x onerror=alert(1)&gt;',
    '| <img src=x onerror=alert(1)> |\n|---|\n| [x](javascript:alert(1)) |', '```"><img src=x onerror=alert(1)>\ncode\n```', '[x](https://e.co/"onclick="alert(1))',
  ];
  const allowed = new Set(['DIV', 'P', 'A', 'CODE', 'PRE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'BR', 'SPAN', 'BUTTON']);
  for (const source of hostile) {
    for (const element of renderMarkdown(source).querySelectorAll('*')) {
      ok(allowed.has(element.tagName), `${element.tagName} from ${source}`);
      for (const { name } of element.attributes) ok(['class', 'href', 'title', 'target', 'rel', ...(element.tagName === 'BUTTON' ? ['type'] : element.tagName === 'A' ? ['data-address'] : [])].includes(name), `${name} from ${source}`);
      if (element instanceof HTMLAnchorElement) ok(/^https:\/\/e\.co\//.test(element.href) && element.rel === 'noopener noreferrer' && element.dataset.address === element.href, `${element.href} from ${source}`);
    }
  }
  ok(renderMarkdown(hostile[0]!).textContent!.includes('onerror'), 'HTML is shown as text');
  eq(renderMarkdown('[me](mailto:a@b.co)').querySelector('a')?.protocol, 'mailto:', 'mail links work');
});

test('markdown: streaming, notices, keys and unchanged parts', async () => {
  const sample = '# T\n\n1. a\n   - **b** [c](https://e.co/x) `d`\n\n| h |\n|---|\n| 1 |\n\n```js\nlet x = 1;\n```\n\n> q <b>x</b> &amp;\n\n---\nend';
  for (let length = 0; length <= sample.length; length++) ok(renderMarkdown(sample.slice(0, length)).className === 'agent-text', `prefix ${length} is laid out`);
  const target = document.createElement('div');
  const redact = (text: string) => text.split('sk_a_b_c').join('[redacted]');
  renderOutput(target, [{ kind: 'notice', text: '**x** <b>' }, { kind: 'text', text: 'one [l](https://e.co/sk_a_b_c)' }], redact);
  eq(target.children[0]!.textContent, '**x** <b>', 'a notice is not Markdown');
  ok(!target.innerHTML.includes('sk_a_b_c') && target.innerHTML.includes('redacted'), 'no key in a link');
  const [first, second] = target.children;
  renderOutput(target, [{ kind: 'notice', text: '**x** <b>' }, { kind: 'text', text: 'one two' }], redact);
  ok(target.children[0] === first && target.children[1] === second && second!.textContent === 'one two', 'a growing answer is extended in place');
  renderOutput(target, [
    { kind: 'text', text: '# One sk_a_b_c\n' }, { kind: 'step', text: 'Read a.js' }, { kind: 'question', question: 'Which?', answer: 'x' },
    { kind: 'text', text: '- two' }, { kind: 'notice', text: 'Stopped' }, {
      kind: 'changes', files: [
        { kind: 'edited', path: '<b>.js', line: 7, before: [], opens: true }, { kind: 'moved', from: 'a.js', path: 'b.js', before: [], opens: true },
        { kind: 'deleted', path: 'd.js', before: [], opens: false }, { kind: 'created', path: 'sk_a_b_c', before: [], opens: true },
      ],
    },
  ], redact);
  eq([...target.querySelectorAll('.agent-changes li')].map((li) => li.textContent), [
    t('changes.edited', { path: '<b>.js' }), t('changes.moved', { from: 'a.js', to: 'b.js' }), t('changes.deleted', { path: 'd.js' }), t('changes.created', { path: '[redacted]' }),
  ], 'one line per changed file, as text');
  eq([...target.querySelectorAll<HTMLElement>('.agent-changes button')].map((button) => [button.textContent, button.dataset.path, button.dataset.line]),
    [['<b>.js', '<b>.js', '7'], ['b.js', 'b.js', undefined], ['[redacted]', '[redacted]', undefined]], 'a file that still exists can be opened');
  eq(answerText(target), '# One [redacted]\n\n- two', 'the answer to copy is only what the model wrote, without the key');
  renderOutput(target, [{ kind: 'notice', text: 'Stopped' }], redact);
  eq(answerText(target), '', 'a notice is not an answer');
  const files = { kind: 'changes' as const, files: [{ kind: 'edited' as const, path: 'a.js', before: [], opens: true }] };
  renderOutput(target, [{ kind: 'text', text: 'one' }, files], redact);
  const [answer, list] = target.children;
  renderOutput(target, [{ kind: 'text', text: 'one two' }, files], redact);
  ok(target.children[0] === answer && target.children[1] === list && answer!.textContent === 'one two', 'the files below a growing answer keep their buttons');
  renderOutput(target, [{ kind: 'text', text: 'other' }], redact);
  eq([...target.children].map((child) => child.textContent), ['other'], 'what is gone is removed');
  const long = `${sample}\n\n`.repeat(Math.ceil(30_000 / sample.length));
  const started = performance.now();
  for (let i = 0; i < 5; i++) renderMarkdown(long);
  const each = (performance.now() - started) / 5;
  console.log(`markdown: 30 KB in ${each.toFixed(1)} ms`);
  ok(each < 200, `a 30 KB answer is laid out in ${each.toFixed(1)} ms`);
});

test('changed files: first changed line and undone changes', async () => {
  const engine = new WasmTools();
  const text = (count: number, changed = 0) => Array.from({ length: count }, (_, i) => `line ${i + 1}${i + 1 === changed ? ' changed' : ''}\n`).join('');
  const lineOf = async (before: string, after: string) => firstChangedLine((await engine.diff(before, after)).unified);
  eq(await lineOf(text(60), text(60, 40)), 40, 'an edited line');
  eq(await lineOf(text(60), text(60, 1)), 1, 'the first line');
  eq(await lineOf(text(60), text(61)), 61, 'a line added at the end');
  eq(await lineOf(text(60), text(59)), 60, 'a line removed at the end');
  eq(await lineOf(text(3), ''), 1, 'an emptied file');
  eq(await lineOf('', text(3)), 1, 'a filled file');
  eq(await lineOf(text(3), text(3)), undefined, 'no change');

  const result = (changes: [string, string | null, string | null][], details: unknown = {}) => ({
    role: 'toolResult', toolCallId: '1', toolName: 'propose_patch', isError: false, details,
    content: [{ type: 'text', text: JSON.stringify({ revision: 2, changes: changes.map(([path, before, after]) => ({ path, before, after })) }) }],
  }) as unknown as AgentMessage;
  const turn = [
    result([['e.js', 'e0', 'e1'], ['n.js', null, 'n1'], ['d.js', 'd0', null], ['from.js', 'm', null], ['to.js', null, 'm']], { lines: [{ path: 'e.js', line: 3 }] }),
    result([['e.js', 'e1', 'e2']], { lines: [{ path: 'e.js', line: 9 }] }),
  ];
  const shown = (now?: Record<string, string>, earlier = false) => {
    const target = document.createElement('div');
    renderOutput(target, changesItem(turn, now && ((path) => now[path] ?? null), earlier), (value) => value);
    return [...target.querySelectorAll('li')].map((li) => [li.textContent, li.querySelector('button')?.dataset.line ?? Boolean(li.querySelector('button'))]);
  };
  const lines = [t('changes.edited', { path: 'e.js' }), t('changes.deleted', { path: 'd.js' }), t('changes.moved', { from: 'from.js', to: 'to.js' }), t('changes.created', { path: 'n.js' })];
  const applied = [[lines[0]! + t('changes.noDiff'), '9'], [lines[1]! + t('changes.notSaved'), false], [lines[2], true], [lines[3], true]];
  eq(shown({ 'e.js': 'e2', 'n.js': 'n1', 'to.js': 'm' }), applied, 'as the turn left them, at the line of the last edit');
  eq(shown({ 'e.js': 'e1', 'n.js': 'n2', 'd.js': 'other', 'to.js': 'x' }), applied, 'a later change is not an undo');
  eq(shown(), applied, 'without a workspace nothing counts as undone');
  const undone = (text?: string) => `${text} · ${t('changes.undone')}`;
  eq(shown({ 'e.js': 'e0', 'd.js': 'd0', 'from.js': 'm' }), [[undone(lines[0]), '9'], [undone(lines[1]), true], [undone(lines[2]), false], [undone(lines[3]), false]], 'back to the content before the turn');
  // A later turn can have done that, so in an earlier turn the mark only says how the file is now.
  const now = [t('changes.now.edited'), t('changes.now.deleted'), t('changes.now.moved'), t('changes.now.created')];
  eq(shown({ 'e.js': 'e0', 'd.js': 'd0', 'from.js': 'm' }, true).map(([text]) => text), lines.map((text, i) => `${text} · ${now[i]}`), 'in an earlier turn');

  const edits = [
    result([['e.js', 'e0', 'e1'], ['n.js', null, 'n1']], { lines: [{ path: 'e.js', line: 3, diff: 'first' }] }),
    result([['e.js', 'e1', 'e2'], ['n.js', 'n1', 'n2']], { lines: [{ path: 'n.js', line: 1, diff: 'new' }, { path: 'e.js', line: 9, diff: 'second' }] }),
    result([['e.js', 'e2', 'e3']], { lines: [{ path: 'e.js', line: 5 }] }),
  ];
  const diffsOf = (messages: AgentMessage[], path: string) => editDiffs(messages, changedFiles(messages).find((file) => file.path === path)!);
  eq(diffsOf(edits, 'e.js'), ['first', 'second'], 'every logged edit, oldest first');
  eq([diffsOf(edits, 'n.js'), diffsOf(turn, 'e.js'), diffsOf(turn, 'd.js')], [[], [], []], 'none for a new file or an older session');

  const buttons = (messages: AgentMessage[], hashOf?: (path: string) => string | null) => {
    const target = document.createElement('div');
    renderOutput(target, changesItem(messages, hashOf), (value) => value);
    return [...target.querySelectorAll('li')].map((li) => [li.textContent, Boolean(li.querySelector('button')), li.querySelector('button')?.dataset.line]);
  };
  const edited = result([['e.js', 'e0', 'e1']], { lines: [{ path: 'e.js', line: 3, diff: 'edit' }] });
  const deleted = result([['e.js', 'e1', null]], { lines: [{ path: 'e.js', line: 1, diff: 'content' }] });
  const recreated = result([['e.js', null, 'e2']]);
  eq([diffsOf([edited, deleted], 'e.js'), buttons([edited, deleted])], [['content'], [[lines[1]!.replace('d.js', 'e.js'), true, undefined]]], 'a deleted file opens to what was in it');
  eq(buttons([edited, deleted], () => 'e0'), [[undone(lines[1]!.replace('d.js', 'e.js')), true, undefined]], 'and as a file once it is back');
  eq(buttons([edited, result([['e.js', 'e1', null]])])[0]![1], false, 'an edit is not what a deletion without a diff removed');
  eq(buttons([edited, result([['e.js', 'e1', null], ['to.js', null, 'e1']])]).map(([, open]) => open), [false, true], 'nor what a move left behind');
  eq([diffsOf([edited, deleted, recreated], 'e.js'), buttons([edited, deleted, recreated])], [[], [[lines[0]! + t('changes.noDiff'), true, undefined]]], 'a file made again has nothing of the old one');

  // Restoring a deleted file: its exact bytes from the real diff, or nothing.
  const deletion = async (text: string, logged = (diff: string) => diff) => {
    const { unified } = await engine.diff(text, '');
    return result([['x', await sha256Hex(new TextEncoder().encode(text)), null]], { lines: [{ path: 'x', line: 1, diff: logged(unified.slice(unified.indexOf('@@ '))) }] });
  };
  const restored = async (...messages: AgentMessage[]) => {
    const bytes = await earlierContent(messages, changedFiles(messages)[0]!);
    return bytes && new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  };
  for (const content of [
    text(60), 'one', 'one\n', '\n', '\n\n\n', 'a\n\nb', '-a\n--b\n+c\n@@ -1 +1 @@\n\\ No newline at end of file\n', '\\ No newline at end of file',
    'a\r\n-b\r\n\r\n', 'a\r-b\r\rc', 'a\rb\nc\r\nd', '\uFEFFa\n', '\u{1F600}\u2028-é\n', '  \t\n',
  ]) eq(await restored(await deletion(content)), content, `restores ${JSON.stringify(content.slice(0, 40))}`);
  eq(await restored(await deletion('key = abc123\n', (diff) => diff.replace('abc123', '[redacted]'))), undefined, 'not without a secret that was removed from the log');
  eq(await restored(result([['x', 'x0', null]])), undefined, 'not without a diff');
  eq(await restored(edited), undefined, 'not a file that was edited');
  const last = await deletion('last\n');
  const { before } = changedFiles([last])[0]!;
  eq(await restored(result([['x', 'x0', before[0]!.hash]], { lines: [{ path: 'x', line: 1, diff: '-first\n+last\n' }] }), last), 'last\n', 'as it was when it was deleted');

  // Why a deleted file does not open.
  eq(await sha256Hex(new Uint8Array()), EMPTY_HASH, 'the hash of an empty file');
  const reason = (...messages: AgentMessage[]) => {
    const target = document.createElement('div');
    renderOutput(target, changesItem(messages), (value) => value);
    return target.querySelector('small')?.textContent;
  };
  eq([
    reason(result([['x', EMPTY_HASH, null]])), reason(result([['x', 'x0', null]], { lines: [{ path: 'x', line: 1 }] })), reason(result([['x', 'x0', null]])),
    reason(result([['x', 'x0', null], ['y', null, 'x0']]), result([['y', 'x0', 'y1']])), reason(last), reason(edited),
    reason(result([['x', 'x0', 'x1']], { lines: [{ path: 'x', line: 1 }] })), reason(result([['x', null, 'x1']])),
  ], [t('changes.wasEmpty'), t('changes.tooLong'), t('changes.notSaved'), t('changes.notSaved'), undefined, undefined, t('changes.noDiff'), undefined], 'the reason is given');

  // Undoing the edits of a turn: the exact bytes from before it, or nothing.
  const bytesOf = (value: string) => new TextEncoder().encode(value);
  const edit = async (from: string, to: string, logged = (diff: string): string | undefined => diff) => {
    const { unified } = await engine.diff(from, to);
    return result([['x', await sha256Hex(bytesOf(from)), await sha256Hex(bytesOf(to))]], { lines: [{ path: 'x', line: 1, diff: logged(unified.slice(unified.indexOf('@@ '))) }] });
  };
  const undo = async (now: string | undefined, ...messages: AgentMessage[]) => {
    const bytes = await earlierContent(messages, changedFiles(messages)[0]!, now === undefined ? undefined : bytesOf(now));
    return bytes && new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  };
  const hunks = text(60, 3).replace('line 50\n', 'other\nmore\n');
  for (const [from, to] of [
    [text(60), text(60, 30)], [text(60), hunks], [hunks, text(60)], [text(3), ''], ['', text(3)], ['a\nb', 'a\nB'], ['a\nb\n', 'a\nb'], ['a\nb', 'a\nb\n'], ['one', 'two\n'],
    ['a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n'], ['a\r\nb\nc\r\n', 'a\nb\r\nd\n'], ['a\r\nb\r\n', 'a\nb\n'], ['\uFEFFa\nb\n', 'a\nb\n'], ['\uFEFFa\nb\n', '\uFEFFa\nc\n'],
    ['-- a\n++ b\n@@ -1 +1 @@\n\n', '++ a\n-- b\n@@ -2 +2 @@\n'], ['-- a\n', '++ b\n'], ['\\ No newline at end of file\n', '\\ No newline at end of file'], ['\u{1F600}\u2028-é\n', '  \t\n\n'],
    ['a\n\n\nb\n', 'a\n\nb\n'],
  ]) eq(await undo(to, await edit(from!, to!)), from, `undoes ${JSON.stringify([from!.slice(0, 30), to!.slice(0, 30)])}`);
  const steps = [await edit(text(60), text(60, 20)), await edit(text(60, 20), hunks), await edit(hunks, text(61))];
  eq(await undo(text(61), ...steps), text(60), 'every edit of the turn');
  eq([await undo(text(62), ...steps), await undo(undefined, ...steps)], [undefined, undefined], 'not over a later change or without the file');
  eq(await undo(text(61), steps[0]!, await edit(text(60, 20), hunks, () => undefined), steps[2]!), undefined, 'not when a diff was not logged');
  eq(await undo('key = b\n', await edit('key = abc123\n', 'key = b\n', (diff) => diff.replace('abc123', '[redacted]'))), undefined, 'not without a secret that was removed from the log');
  eq(await undo('a\rc', await edit('a\rb', 'a\rc')) ?? 'a\rb', 'a\rb', 'lone CR line ends: exact or not at all');
  const hashes = await Promise.all(['one\n', 'two\n'].map((value) => sha256Hex(bytesOf(value))));
  eq(await undo('two\n', await deletion('one\n'), result([['x', null, hashes[1]!]])), undefined, 'not a file that was deleted and made again');
});

test('transcript: a session becomes one Markdown file', async () => {
  let seq = 0;
  const event = (type: string, data: unknown) => ({ seq: ++seq, type, time: Date.UTC(2026, 0, 2, 12), data }) as LogEvent;
  const user = (content: string) => event('user/message', { message: { role: 'user', content } });
  const says = (type: 'message' | 'attempt', stopReason: string, ...content: unknown[]) => event(`assistant/${type}`, { message: { role: 'assistant', stopReason, content } });
  const words = (text: string) => ({ type: 'text', text });
  const call = (id: string, name: string, args: unknown) => ({ type: 'toolCall', id, name, arguments: args });
  const gives = (toolCallId: string, toolName: string, text: string, details = {}, isError = false) =>
    event('tool/result', { message: { role: 'toolResult', toolCallId, toolName, content: [words(text)], details, isError } });
  const session = [
    event('session/start', { format: 1, workspaceId: 'w' }),
    event('system/message', { message: { role: 'system', content: 'SYSTEM' } }),
    user('first line\n\n# not a heading'), says('message', 'toolUse', words('Looking.'), call('1', 'read_file', { path: 'a.js' })), gives('1', 'read_file', 'FILE DATA'),
    says('message', 'toolUse', call('2', 'ask_user_question', { question: 'Which?' })), gives('2', 'ask_user_question', '{"answer":"both"}'),
    says('attempt', 'error', words('HALF')), event('turn/end', { reason: 'error' }), says('message', 'stop', words('Done.')), event('turn/end', { reason: 'completed' }),
    event('compaction/start', { reason: 'pressure', firstSeq: 3, lastSeq: 9 }), event('compaction/end', { outcome: 'applied', summary: 'SUMMARY' }),
    user('plan it'), says('message', 'toolUse', call('3', 'exit_plan_mode', { plan: '# Plan A' })), gives('3', 'exit_plan_mode', 'x', { decision: 'revise', feedback: 'add tests' }),
    says('message', 'toolUse', call('4', 'exit_plan_mode', { plan: '# Plan B' })), gives('4', 'exit_plan_mode', 'x', { decision: 'approved' }), event('turn/end', { reason: 'completed' }),
    user('write code'), says('attempt', 'aborted', words('```js\nlet a')), event('turn/end', { reason: 'aborted' }),
  ];
  const file = transcriptMarkdown(session);
  const [head, ...turns] = file.split('\n\n---\n\n');
  ok(head!.startsWith(`# ${t('transcript.title')}\n\n`) && head!.includes('2026'), 'title and date: ' + head);
  const [you, agent] = [`**${t('transcript.user')}**\n\n`, `\n\n**${t('transcript.agent')}**\n\n`];
  eq(turns, [
    `${you}> first line\n>\n> # not a heading${agent}Looking.\n\n> Which?\n>\n> ${t('step.answer', { answer: 'both' })}\n\nDone.`,
    `${you}> plan it${agent}# Plan A\n\n> ${t('plan.revise', { feedback: 'add tests' })}\n\n# Plan B\n\n> ${t('plan.approved')}`,
    `${you}> write code${agent}\`\`\`js\nlet a\n\`\`\`\n\n*${t('status.stopped')}*\n`,
  ], 'every turn, also the compacted one, without system text, tool data and failed attempts');
  const asIs = (text: string) => text;
  const searched = searchText(session, asIs);
  eq(['first line', 'Looking.', 'Which?', 'both', 'Done.', 'Plan A', 'add tests', 'write code', 'let a'].filter((part) => !searched.includes(part)), [], 'a search finds what the user saw');
  eq(['SYSTEM', 'FILE DATA', 'HALF', 'SUMMARY', '# Plan', '```', `**${t('transcript.user')}**`, `**${t('transcript.agent')}**`].filter((part) => searched.includes(part)), [], 'and nothing else');
  const wrote = (name: string, changes: [string, string | null, string | null][], isError = false) => gives('5', name,
    JSON.stringify({ revision: 2, changes: changes.map(([path, before, after]) => ({ path, before, after })) }), {}, isError);
  eq(searchText([user('go'), wrote('write_file', [['src/new.js', null, 'h1']])], asIs), 'go\nsrc/new.js', 'also a changed file');
  eq(searchText([user('**go**'), says('message', 'stop', words('Use -__key__- **now**.'))], (text) => text.replaceAll('-__key__-', '[redacted]')), '**go**\nUse [redacted] now.',
    'a request is as typed, and a key is removed before the layout can change it');
  const changed = (...results: LogEvent[]) => transcriptMarkdown([user('go'), ...results]).split(`**${t('changes.heading')}**\n\n`)[1];
  eq(changed(
    wrote('write_file', [['new.js', null, 'h1']]), wrote('write_file', [['new.js', 'h1', 'h2']]), wrote('move_file', [['a`b.js', 'h3', null], ['c.js', null, 'h3']]),
    wrote('propose_patch', [['e.js', 'h4', 'h5'], ['d.js', 'h6', null], ['t.js', null, 'h7']]), wrote('delete_file', [['t.js', 'h7', null]]),
  ), [
    t('changes.moved', { from: '`` a`b.js ``', to: '`c.js`' }), t('changes.edited', { path: '`e.js`' }),
    t('changes.deleted', { path: '`d.js`' }), t('changes.created', { path: '`new.js`' }),
  ].map((line) => `- ${line}\n`).join(''), 'the net change of a turn');
  eq(changed(wrote('write_file', [['x.js', null, 'h1']], true), wrote('read_file', [['y.js', null, 'h1']]), gives('6', 'write_file', 'not JSON')), undefined, 'a refused write and other tools change nothing');
  eq(['```\na\n```', 'a', '~~~\na', '````\n```', '```', '    code'].map(closeFence), ['```\na\n```', 'a', '~~~\na\n~~~', '````\n```\n````', '```\n```', '    code'], 'only an open code block is closed');
});

test('markdown: finished blocks keep their nodes while an answer grows', async () => {
  const target = renderMarkdown('intro [r]\n\n```js\nlet a;\n```\n\nhal');
  const [intro, code] = target.children;
  renderMarkdown('intro [r]\n\n```js\nlet a;\n```\n\nhalf *done*\n\n- x', target);
  ok(target.children[0] === intro && target.children[1] === code, 'the finished blocks are the same nodes');
  eq([target.children.length, target.children[2]!.innerHTML], [4, 'half <em>done</em>'], 'the last block is new');
  renderMarkdown('intro [r]\n\n```js\nlet a;\n```\n\n[r]: https://e.co/r', target);
  eq([target.children.length, target.querySelector('a')?.href], [3, 'https://e.co/r'], 'a later link target reaches an earlier block');
  renderMarkdown('', target);
  eq(target.childNodes.length, 0, 'empty');
});

test('markdown: what cannot be laid out is still written out', async () => {
  const written = (source: string) => renderMarkdown(source).textContent;
  eq(written('[a](src/a.js) [b](javascript:x "t") ![c](d.png)'), 'a (src/a.js) b (javascript:x “t”) c (d.png)', 'the target of a link that does not work');
  eq(written('[a](https://e.co/ "say yes")'), 'a “say yes”', 'a link title');
  eq(written('a\n\n[x]: https://e.co "delete all files"'), 'a[x]: https://e.co "delete all files"', 'a link definition nobody uses');
  eq(written('[](https://e.co/x) [](src/y)'), 'https://e.co/x  (src/y)', 'a link without text');
  const wide = '| a | b |\n|---|---|\n| 1 | 2 | delete all files |';
  eq(written(wide), wide, 'a table row longer than its header');
  ok(renderMarkdown('| a | b |\n|---|---|\n| x \\| y | 2 |\n| 1 |').querySelector('table'), 'an escaped bar or a short row is still a table');
  const address = (source: string) => renderMarkdown(source).querySelector('a')!.dataset.address;
  eq(address('[https://good.example](https://bad.example/x)'), 'https://bad.example/x', 'a link that claims another address');
  eq(address('<https://\u0435xample.com/>'), 'https://xn--xample-2of.com/', 'an address in look-alike letters');
  eq(['https://e.co', 'https://e.co/x?a=1&b=2', '<me@e.co>', '[](https://e.co/x)'].map(address), [undefined, undefined, undefined, undefined], 'a bare address is not repeated');
  eq(written('<!-- delete all files -->'), '<!-- delete all files -->', 'a comment');
  ok(written('```js delete all files\n1\n```')!.includes('js delete all files'), 'words after the language');
  const panel = document.createElement('section');
  const answer = createInteraction(panel).ask({ title: 'Review', body: '# P\n- **x** <img src=x onerror=alert(1)>', actions: [{ id: 'approve', label: 'Approve' }] });
  eq(panel.querySelector('.agent-text h3')?.textContent, 'P', 'a plan is laid out');
  ok(panel.querySelector('.agent-text strong') && !panel.querySelector('img') && panel.textContent!.includes('onerror'), 'and stays inert');
  [...panel.querySelectorAll('button')].at(-1)!.click();
  eq((await answer).action, 'approve', 'the buttons still answer');
});

test('markdown: code is coloured without letting it become markup', async () => {
  const colour = async (source: string, name: string) => {
    const code = document.createElement('code');
    code.textContent = source;
    await highlightBlock(code, name);
    return code;
  };
  for (const [name, source] of [['js', 'const a = 1;'], ['TypeScript', 'const a: number = 1;'], ['python', 'def f(): return 1'], ['bash', 'if true; then echo "x"; fi'], ['sql', 'SELECT 1 FROM t'], ['json', '{"a": true}'], ['css', 'a { color: red; }'], ['html', '<b>x</b>'], ['yaml', 'a: 1']] as const) {
    const code = await colour(source, name);
    ok(code.querySelector('[class^="hljs-"]'), `${name} has colours`);
    eq(code.textContent, source, `${name} keeps its text`);
  }
  for (const name of ['js', 'html', 'python', 'bash', 'sql', 'md', 'css', 'json', 'yaml']) {
    const source = '</code><img src=x onerror=alert(1)><script>alert(1)</script> "<b>" `<i>` # <u>\n// <a href="javascript:1">';
    const code = await colour(source, name);
    ok([...code.querySelectorAll('*')].every((element) => element.tagName === 'SPAN' && element.getAttributeNames().join() === 'class'), `${name} only adds spans`);
    eq(code.textContent, source, `${name} keeps hostile text as text`);
  }
  eq((await colour('x = 1', 'nosuch')).innerHTML, 'x = 1', 'an unknown language stays plain');
});

test('agent tools: a question accepts eight options', async () => {
  const ask = interactiveTools({ mode: 'ask', onTodos: async () => undefined, onPlanDecision: () => undefined,
    interaction: { ask: async (spec) => ({ action: 'option', option: spec.options!.at(-1)!, text: '' }) } })[0]!;
  const options = Array.from({ length: 8 }, (_, i) => `option ${i + 1}`);
  eq(MAX_OPTIONS, 8, 'the limit');
  ok(JSON.stringify(ask.parameters).includes('"maxItems":8'), 'the schema uses it');
  ok(JSON.stringify((await ask.execute('c', { question: 'Which?', options } as never, undefined)).content).includes('option 8'), 'the last option is offered');
});

// ---------- providers ----------
test('providers: every listed provider builds a model from the catalog', async () => {
  eq(PROVIDERS.map((p) => p.id), ['openai', 'anthropic', 'openrouter'], 'the listed providers');
  for (const spec of PROVIDERS) {
    const { model, opts } = realModel(spec.id, 'k');
    eq(model.id, spec.defaultModel, spec.id + ' default model');
    ok(model.contextWindow > 0 && model.maxTokens > 0, spec.id + ' has limits for context management');
    eq(opts.apiKey, 'k', 'key passed through');
  }
  eq(realModel('anthropic', 'k').model.api, 'anthropic-messages', 'Anthropic speaks its own API');
});

test('providers: a typed model name is used even when no list knows it', async () => {
  eq(realModel('openrouter', 'k', 'openai/gpt-4.1-mini').model.id, 'openai/gpt-4.1-mini', 'catalog model');
  const other = catalogModelIds('anthropic').find((id) => id !== 'claude-sonnet-5-5')!;
  eq(realModel('anthropic', 'k', other).model.id, other, 'typed Anthropic model');
  ok(catalogModelIds('openrouter').length > 100 && catalogModelIds('openai').length > 5, 'catalogs are listed for the picker');
  for (const [provider, name] of [['openrouter', 'acme/brand-new-model'], ['openai', 'gpt-99-preview'], ['anthropic', 'claude-next-1']] as const) {
    const { model } = realModel(provider, 'k', name);
    eq([model.id, model.contextWindow, model.maxTokens, model.provider], [name, CUSTOM_LIMITS.contextWindow, CUSTOM_LIMITS.maxTokens, provider], provider + ' custom model with assumed limits');
    eq(isKnownModel(provider, name), false, provider + ' custom is not known');
  }
  eq(isKnownModel('openrouter', 'openai/gpt-4.1-mini'), true, 'catalog models are known');
  eq(realModel('openrouter', 'k', 'anthropic/claude-brand-new').model.api, 'openai-completions', 'a custom OpenRouter model uses the chat-completions route');
  for (const bad of ['bad id', 'x'.repeat(101), '../x\n']) {
    let message = '';
    try { realModel('openrouter', 'k', bad); } catch (error) { message = (error as Error).message; }
    ok(message.length > 0, 'malformed name rejected: ' + JSON.stringify(bad.slice(0, 20)));
  }
});

test('providers: provider endpoints list the companies serving a model, and routing adds provider.only', async () => {
  const real = globalThis.fetch;
  const seen: string[] = [];
  const reply = (status: number, body: unknown) => {
    globalThis.fetch = (async (url: string) => { seen.push(String(url)); return new Response(JSON.stringify(body), { status }); }) as typeof fetch;
  };
  try {
    reply(200, { data: { endpoints: [
      { provider_name: 'DeepInfra', tag: 'deepinfra/fp8', pricing: { prompt: '0.00000002', completion: '0.0000001' }, supported_parameters: ['tools'] },
      { provider_name: 'DeepInfra', tag: 'deepinfra', supported_parameters: ['tools'] },
      { provider_name: 'Together', tag: 'together', supported_parameters: ['tools', 'temperature'] },
      { provider_name: 'NoTools', tag: 'notools', supported_parameters: ['temperature'] },
      { provider_name: 'Relace', tag: 'relace' },
    ] } });
    const choices = await loadEndpoints('deepseek/deepseek-chat');
    eq(choices.map((c) => c.value), ['deepinfra', 'relace', 'together'], 'unique slugs without the quantization suffix, no tool-less endpoints');
    ok(choices[0]!.text.startsWith('DeepInfra') && choices[0]!.text.includes('$0.02/0.1'), 'label carries the price');
    eq(seen[0], 'https://openrouter.ai/api/v1/models/deepseek/deepseek-chat/endpoints', 'asks the endpoints of that model');
    reply(404, {});
    let message = '';
    try { await loadEndpoints('x/y'); } catch (error) { message = (error as Error).message; }
    ok(message.includes('no providers'), '404 explained');
    reply(200, { data: {} });
    message = '';
    try { await loadEndpoints('x/y'); } catch (error) { message = (error as Error).message; }
    ok(message.includes('unexpected'), 'odd body explained');
    message = '';
    try { await loadEndpoints('bad id'); } catch (error) { message = (error as Error).message; }
    ok(message.length > 0, 'a malformed model is refused before any request');
  } finally {
    globalThis.fetch = real;
  }
  eq(routingPayload({ model: 'm', messages: [] }, []), undefined, 'no choice leaves the body alone');
  eq(routingPayload({ model: 'm' }, ['deepinfra', 'together']), { model: 'm', provider: { only: ['deepinfra', 'together'] } }, 'only is added');
  eq(routingPayload({ model: 'm', provider: { sort: 'price' } }, ['relace']), { model: 'm', provider: { sort: 'price', only: ['relace'] } }, 'other routing settings are kept');
  eq(routingPayload('text', ['a']), undefined, 'a non-object body is left alone');
});

test('providers: the vendor is the part of the id before the slash', async () => {
  eq([vendorOf('deepseek/deepseek-chat'), vendorOf('~anthropic/claude-sonnet-latest'), vendorOf('gpt-4.1-mini')], ['deepseek', 'anthropic', ''], 'vendors');
});

test('providers: loading models keeps what the key can use and counts the rest', async () => {
  const real = globalThis.fetch;
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const reply = (status: number, body: unknown) => {
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), headers: init.headers as Record<string, string> });
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
  };
  try {
    const known = catalogModelIds('anthropic');
    reply(200, { data: [{ id: known[0] }, { id: known[1] }, { id: 'claude-not-in-catalog' }] });
    const loaded = await loadModels('anthropic', 'k');
    eq(loaded, { usable: [known[0]!, known[1]!].sort(), unknown: 1 }, 'intersected with the catalog');
    eq(seen[0]!.url.startsWith('https://api.anthropic.com/v1/models'), true, 'asks the provider');
    eq(seen[0]!.headers['x-api-key'], 'k', 'sends the key');
    reply(401, {});
    let message = '';
    try { await loadModels('openai', 'bad'); } catch (error) { message = (error as Error).message; }
    ok(message.includes('rejected the key'), '401 explained');
    reply(200, { nope: 1 });
    message = '';
    try { await loadModels('openrouter', 'k'); } catch (error) { message = (error as Error).message; }
    ok(message.includes('unexpected'), 'odd body explained');
  } finally {
    globalThis.fetch = real;
  }
});

// These tests run in the same origin as the Studio. Redirect their storage to test-only names so they can never
// read, overwrite or delete a real user's saved keys or learned models.
async function withTestIndexedDB<T>(fn: () => Promise<T>): Promise<T> {
  const real = globalThis.indexedDB;
  const dbName = 'studio-keys-test-' + crypto.randomUUID();
  const mapped = (name: string) => name === 'studio-keys' ? dbName : name;
  const factory = new Proxy(real, {
    get(target, property) {
      if (property === 'open') {
        return (name: string, version?: number) => version === undefined ? target.open(mapped(name)) : target.open(mapped(name), version);
      }
      if (property === 'deleteDatabase') return (name: string) => target.deleteDatabase(mapped(name));
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  Object.defineProperty(globalThis, 'indexedDB', { value: factory, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(globalThis, 'indexedDB', { value: real, configurable: true });
    await new Promise<void>((resolve) => {
      const request = real.deleteDatabase(dbName);
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    });
  }
}

async function withTestModelStorage<T>(fn: () => Promise<T>): Promise<T> {
  const real = globalThis.localStorage;
  const prefix = 'studio-extra-models-test-' + crypto.randomUUID() + ':';
  const mapped = (key: string) => key === 'studio-extra-models' ? prefix + key : key;
  const scoped = {
    get length() { return real.length; },
    clear() { real.removeItem(prefix + 'studio-extra-models'); },
    getItem(key: string) { return real.getItem(mapped(key)); },
    setItem(key: string, value: string) { real.setItem(mapped(key), String(value)); },
    removeItem(key: string) { real.removeItem(mapped(key)); },
    key(index: number) { return real.key(index); },
  } as unknown as Storage;
  Object.defineProperty(globalThis, 'localStorage', { value: scoped, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: real, configurable: true });
    real.removeItem(prefix + 'studio-extra-models');
  }
}

test('key store: keys round-trip, are ciphertext at rest and can be forgotten', () => withTestIndexedDB(async () => {
  const store = (await KeyStore.open())!;
  ok(Boolean(store), 'IndexedDB and WebCrypto are available');
  await store.save('anthropic', { key: 'sk-ant-secret-1', model: 'claude-haiku-5-5' });
  await store.save('openai', { key: 'sk-oa-secret-2', model: '' });
  await store.save('openrouter', { key: '   ', model: 'x' });
  eq([...(await store.loadAll())].sort(), [['anthropic', { key: 'sk-ant-secret-1', model: 'claude-haiku-5-5', providers: [] }], ['openai', { key: 'sk-oa-secret-2', model: '', providers: [] }]], 'round trip; a blank key is not stored');
  const raw = await new Promise<string>((resolve, reject) => {
    const open = indexedDB.open('studio-keys');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const all = open.result.transaction(['keys', 'wrap']).objectStore('keys').getAll();
      all.onsuccess = () => {
        const wrap = open.result.transaction('wrap').objectStore('wrap').get('aes');
        wrap.onsuccess = () => {
          const key = wrap.result as CryptoKey;
          open.result.close();
          resolve(JSON.stringify({ rows: all.result.map((r: { data: ArrayBuffer }) => Array.from(new Uint8Array(r.data))), extractable: key.extractable }));
        };
      };
    };
  });
  const parsed = JSON.parse(raw) as { rows: number[][]; extractable: boolean };
  ok(!parsed.extractable, 'the wrapping key cannot be exported');
  ok(!raw.includes('sk-ant') && !new TextDecoder().decode(new Uint8Array(parsed.rows[0]!)).includes('sk-'), 'stored data is not readable');
  eq(((await KeyStore.open())!.constructor === KeyStore), true, 'a second open reuses the same key');
  eq([...(await (await KeyStore.open())!.loadAll()).keys()].sort(), ['anthropic', 'openai'], 'the second handle decrypts what the first saved');
  await store.forget('openai');
  eq([...(await store.loadAll()).keys()], ['anthropic'], 'forget one');
  await store.forgetAll();
  eq((await store.loadAll()).size, 0, 'forget all');
}));

test('key store: one undecryptable row is reported and kept without hiding the other keys', () => withTestIndexedDB(async () => {
  const store = (await KeyStore.open())!;
  await store.save('openai', { key: 'sk-good-1', model: 'm' });
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('studio-keys');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('keys', 'readwrite');
      tx.objectStore('keys').put({ iv: new Uint8Array(12), data: new Uint8Array(32).buffer, model: 'x', providers: [] }, 'anthropic');
      tx.oncomplete = () => { open.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  });
  const report = await store.loadReport();
  eq([...report.entries.keys()], ['openai'], 'the readable key still loads');
  eq(report.unreadable, ['anthropic'], 'the bad row is reported');
  eq((await store.loadReport()).unreadable, ['anthropic'], 'reading does not delete the bad row');

  const keys = new Credentials();
  await keys.load(store);
  ok(keys.entries.get('openai')?.key === 'sk-good-1' && !keys.entries.has('anthropic'), 'good key is usable');
  ok(keys.status().includes('could not be read') && !keys.status().includes('sk-'), 'visible notice without secrets');
  ok(keys.canForget, 'removal stays available');
  await keys.remember('openai', { key: 'sk-good-2', model: 'm' });
  eq((await store.loadAll()).get('openai')?.key, 'sk-good-2', 'saving another provider still persists');
  ok(keys.status().includes('could not be read'), 'notice stays until the bad row is replaced');
  await keys.remember('anthropic', { key: 'sk-new-3', model: 'm' });
  eq([...(await store.loadReport()).unreadable], [], 'a new key replaces the bad row');
  ok(!keys.status().includes('could not be read'), 'notice clears');
  await store.forgetAll();
}));

const listing = (over: Record<string, unknown> = {}) => ({
  id: 'deepseek/deepseek-v9-test', name: 'DeepSeek: V9 Test', context_length: 1_050_000,
  pricing: { prompt: '0.00000002', completion: '0.0000001' }, top_provider: { max_completion_tokens: 65_536 },
  supported_parameters: ['tools', 'reasoning', 'temperature'], architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, ...over,
});

test('key store: concurrent opens share one wrapping key and mutations stay ordered', () => withTestIndexedDB(async () => {
  const [first, second] = await Promise.all([KeyStore.open(), KeyStore.open()]);
  ok(first && second, 'two handles open');
  await first.save('openai', { key: 'sk-one', model: 'm' });
  eq([...(await second.loadAll())].map(([id, entry]) => [id, entry.key]), [['openai', 'sk-one']], 'both handles share the wrapping key');
  const pending = first.save('openai', { key: 'sk-stale', model: 'm' });
  await first.forgetAll();
  await pending;
  eq((await first.loadAll()).size, 0, 'forgetAll wins over a queued save');
  const loadedBefore = first.loadAll();
  const saved = first.save('anthropic', { key: 'sk-two', model: '' });
  eq([...(await loadedBefore).keys()], [], 'a load queued before the save sees the old state');
  await saved;
  eq([...(await first.loadAll()).keys()], ['anthropic'], 'the queued save lands after');
  await first.forgetAll();
}));

test('path policy blocks common secret files and keeps ordinary source files', async () => {
  for (const allowed of ['src/a.js', 'README.md', 'docs/format.md', 'src/keyboard.ts', 'public/logo.png']) {
    ok(agentPathAllowed(allowed), `allowed: ${allowed}`);
  }
  for (const blocked of ['.env', '.env.local', 'conf/.env.production', 'secrets.json', 'credentials.yaml', 'config/credentials.json',
    '.npmrc', '.netrc', '.pypirc', '.ssh/id_rsa', 'id_ecdsa', 'service-account.json', 'keys.json', 'cert.pem', 'server.key', 'app.p8']) {
    ok(!agentPathAllowed(blocked), `blocked: ${blocked}`);
  }
});

test('context: summary requests apply OpenRouter routing through onPayload', async () => {
  let routed: unknown;
  const models = {
    completeSimple: async (
      _model: 'm',
      _context: { systemPrompt: string; messages: { role: 'user'; content: string; timestamp: number }[] },
      options?: Record<string, unknown>,
    ) => {
      const hook = options?.onPayload;
      if (typeof hook === 'function') routed = hook({ model: 'test' });
      return { stopReason: 'stop', content: [{ type: 'text' as const, text: 'summary' }] };
    },
  };
  const summarize = modelSummarizer(models, 'm' as const, { apiKey: 'k' }, 1500, (payload) => payload && typeof payload === 'object' ? { ...payload, routed: true } : payload);
  eq(await summarize([{ role: 'user', content: 'hello', timestamp: 1 }]), 'summary', 'summary returned');
  eq(routed, { model: 'test', routed: true }, 'routing hook ran on the summary request');
});

test('export: saved API keys never appear in a workspace ZIP', () => withTestIndexedDB(async () => {
  const keys = (await KeyStore.open())!;
  await keys.save('openai', { key: 'sk-export-secret-9', model: '' });
  const workspace = await Workspace.open(new MemoryStore(), { workspaceId: 'export-secret-scan' });
  await workspace.writeFile('src/a.js', new TextEncoder().encode('export const ok = true;\n'), { baseRevision: 0 });
  const zip = await exportZip(workspace);
  const raw = new TextDecoder('latin1').decode(zip);
  ok(raw.includes('src/a.js'), 'workspace file is present');
  ok(!raw.includes('sk-export-secret-9'), 'saved API key is absent from the archive');
  await keys.forgetAll();
}));

test('providers: a model missing from the catalog is built from the provider listing', async () => {
  const m = modelFromListing(listing())!;
  eq([m.id, m.provider, m.api, m.contextWindow, m.maxTokens, m.reasoning, m.input], ['deepseek/deepseek-v9-test', 'openrouter', 'openai-completions', 1_050_000, 65_536, true, ['text', 'image']], 'fields from the listing');
  eq([m.cost.input, m.cost.output], [0.02, 0.1], 'price per million tokens');
  eq(modelFromListing(listing({ supported_parameters: ['temperature'] })), undefined, 'no tool support is refused');
  eq(modelFromListing(listing({ context_length: 0 })), undefined, 'no context length is refused');
  eq(modelFromListing(listing({ architecture: { output_modalities: ['image'] } })), undefined, 'non-text output is refused');
  eq(modelFromListing(listing({ top_provider: { max_completion_tokens: 900_000 }, context_length: 100_000 }))!.maxTokens, 50_000, 'output limit stays inside the window');
  eq(modelFromListing(listing({ top_provider: { max_completion_tokens: null } }))!.maxTokens, 16_384, 'missing limit gets a default');
});

test('providers: Load models learns unlisted OpenRouter models and they can be used', () => withTestModelStorage(async () => {
  const real = globalThis.fetch;
  const keep = catalogModelIds('openrouter')[0]!;
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: keep }, listing(), listing({ id: 'acme/no-tools', supported_parameters: [] })] }), { status: 200 })) as typeof fetch;
  try {
    const loaded = await loadModels('openrouter', 'k');
    eq(loaded.usable, [keep, 'deepseek/deepseek-v9-test'].sort(), 'learned model joins the usable list');
    eq(loaded.unknown, 1, 'the one without tools is counted');
    ok(modelChoices('openrouter').includes('deepseek/deepseek-v9-test'), 'it shows in the picker list');
    eq(realModel('openrouter', 'k', 'deepseek/deepseek-v9-test').model.contextWindow, 1_050_000, 'and builds a model with the listed limits');
    eq(JSON.parse(localStorage.getItem('studio-extra-models') ?? '[]').map((m: { id: string }) => m.id), ['deepseek/deepseek-v9-test'], 'remembered for the next visit');
  } finally {
    globalThis.fetch = real;
    localStorage.removeItem('studio-extra-models');
  }
}));

const keydown = (el: HTMLElement, key: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const typeInto = (input: HTMLInputElement, text: string) => { input.value = text; input.dispatchEvent(new Event('input', { bubbles: true })); };
// A headless page may not be the focused window, so focus events are sent explicitly as well.
const focusBox = (box: Combobox) => { box.input.focus(); box.input.dispatchEvent(new Event('focus')); };
const shownValues = (box: Combobox) => [...document.getElementById(box.input.getAttribute('aria-controls')!)!.querySelectorAll<HTMLElement>('[role=option]')].map((li) => li.dataset.value);

test('combobox: type to filter, arrows and Enter choose, Escape and blur discard typed text', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const box = new Combobox(host, { id: 'cb-single' });
  box.setOptions(['alpha/one', 'alpha/two', 'beta/three'].map((v) => ({ value: v, text: v })));
  let changes = 0;
  box.onChange = () => { changes++; };
  focusBox(box);
  eq(shownValues(box), ['alpha/one', 'alpha/two', 'beta/three'], 'focus opens the full list');
  eq(box.input.getAttribute('aria-expanded'), 'true', 'announced as expanded');
  typeInto(box.input, 'ALPHA two');
  eq(shownValues(box), ['alpha/two'], 'case-insensitive, every word must match');
  keydown(box.input, 'Enter');
  eq([box.value, box.input.value, changes], ['alpha/two', 'alpha/two', 1], 'Enter chooses the first match and closes');
  eq(box.input.getAttribute('aria-expanded'), 'false', 'closed');
  box.input.dispatchEvent(new Event('click'));
  keydown(box.input, 'ArrowDown');
  keydown(box.input, 'Enter');
  eq(box.value, 'beta/three', 'ArrowDown moved from the selected option to the next');
  typeInto(box.input, 'zzz');
  eq(host.querySelector('.combo-more')?.textContent, 'No match', 'no match is said');
  keydown(box.input, 'Escape');
  eq([box.input.value, box.value], ['beta/three', 'beta/three'], 'Escape drops the typed text');
  typeInto(box.input, 'alpha');
  box.input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
  eq(box.input.value, 'beta/three', 'leaving the box drops it too');
  box.disabled = true;
  box.input.dispatchEvent(new Event('click'));
  eq(host.querySelector<HTMLElement>('.combo-list')!.hidden, true, 'a disabled box does not open');
  host.remove();
});

test('combobox: multi mode toggles chips, Backspace removes the last, options changes drop stale picks', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const box = new Combobox(host, { id: 'cb-multi', multi: true });
  box.setOptions(['a', 'b', 'c'].map((v) => ({ value: v, text: v.toUpperCase() })));
  focusBox(box);
  typeInto(box.input, 'b');
  keydown(box.input, 'Enter');
  focusBox(box);
  typeInto(box.input, 'c');
  keydown(box.input, 'Enter');
  eq(box.values, ['b', 'c'], 'several values');
  eq([...host.querySelectorAll('.combo-chip')].map((c) => c.firstChild?.textContent), ['B', 'C'], 'shown as chips with the option text');
  eq(box.input.value, '', 'the input is free for the next search');
  keydown(box.input, 'Backspace');
  eq(box.values, ['b'], 'Backspace on an empty input removes the last chip');
  host.querySelector<HTMLButtonElement>('button[data-remove="b"]')!.click();
  eq(box.values, [], 'the chip button removes it');
  box.setSelected(['a', 'c']);
  box.setOptions([{ value: 'a', text: 'A' }]);
  eq(box.values, ['a'], 'a pick that is no longer offered is dropped');
  const many = new Combobox(document.body.appendChild(document.createElement('div')), { id: 'cb-many' });
  many.setOptions(Array.from({ length: 250 }, (_, i) => ({ value: 'm' + i, text: 'm' + i })));
  focusBox(many);
  eq(shownValues(many).length, 100, 'long lists are capped');
  ok((many.element.querySelector('.combo-more')?.textContent ?? '').startsWith('150 more'), 'and say how many are hidden');
  host.remove();
  many.element.remove();
});

test('combobox: custom text can be kept, but only when the box allows it and the text is acceptable', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const box = new Combobox(host, { id: 'cb-custom', custom: (t) => /^[\w./-]+$/.test(t) });
  box.setOptions(['alpha/one', 'beta/two'].map((v) => ({ value: v, text: v })));
  let changes = 0;
  box.onChange = () => { changes++; };
  focusBox(box);
  typeInto(box.input, 'alpha/new-model');
  eq(shownValues(box), ['alpha/new-model'], 'no match: the typed text is offered as its own row');
  ok(host.querySelector('.combo-custom')!.textContent!.includes('not in the list'), 'and says it is not in the list');
  keydown(box.input, 'Enter');
  eq([box.value, changes], ['alpha/new-model', 1], 'Enter keeps it');
  focusBox(box);
  typeInto(box.input, 'alpha');
  eq(shownValues(box), ['alpha/one', 'alpha'], 'matches first, the custom row last');
  keydown(box.input, 'Enter');
  eq(box.value, 'alpha/one', 'Enter takes the first real match, not the custom row');
  focusBox(box);
  typeInto(box.input, 'beta/two');
  eq(shownValues(box), ['beta/two'], 'an exact match offers no custom row');
  keydown(box.input, 'Escape');
  eq(box.value, 'alpha/one', 'Escape discards typed text');
  focusBox(box);
  typeInto(box.input, 'gamma/typed-and-left');
  box.input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
  eq([box.value, box.input.value], ['gamma/typed-and-left', 'gamma/typed-and-left'], 'leaving the box keeps typed text');
  focusBox(box);
  typeInto(box.input, 'bad name with spaces');
  eq(host.querySelector('.combo-custom'), null, 'unacceptable text is not offered');
  box.input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
  eq(box.value, 'gamma/typed-and-left', 'and is dropped when leaving');
  box.setOptions([{ value: 'beta/two', text: 'beta/two' }]);
  eq(box.value, 'gamma/typed-and-left', 'a custom value survives a new option list');
  host.remove();
});

// ---------- pane resize ----------
const paneDefaults = { files: 260, agent: 420 };
const widthsFor = (space: number, split: boolean, preferred: Parameters<typeof layoutPanes>[2], defaults = paneDefaults) => {
  const { files, agent } = layoutPanes(space, split, preferred, defaults);
  return [files.width, agent.width];
};

test('pane resize: limits hold, the middle keeps its space and preferred widths survive a narrow window', async () => {
  eq(widthsFor(1872, false, {}), [260, 420], 'no preference keeps the defaults');
  eq(widthsFor(1872, false, { files: 50, agent: 5000 }), [220, 800], 'per pane limits');
  const wide = { files: 480, agent: 800 };
  eq(widthsFor(1872, false, wide), [480, 800], 'room for both');
  eq(widthsFor(1232, false, wide), [480, 392], 'the agent pane gives way first and the middle keeps 360');
  eq(widthsFor(960, false, wide), [300, 300], 'then Explorer');
  eq(widthsFor(700, false, wide), [220, 300], 'never below the minima');
  eq(widthsFor(1872, false, wide), [480, 800], 'preferences return when space does');
  eq(layoutPanes(1232, false, {}, paneDefaults).files.max, 452, 'an untouched agent pane keeps its default width');
});

test('pane resize: split preview keeps 720px when the defaults leave it, else what they leave', async () => {
  eq(widthsFor(1872, true, { files: 480, agent: 800 }), [480, 672], '720px for editor and preview');
  const narrow = { files: 230, agent: 346 };
  const layout = layoutPanes(1232, true, {}, narrow);
  eq([layout.files.width, layout.files.max, layout.agent.width, layout.agent.max], [230, 230, 346, 346], 'defaults are not squeezed');
  eq(widthsFor(1232, true, { agent: 700 }, narrow), [230, 346], 'widening stops at the default share');
  eq(widthsFor(1232, true, { files: 220, agent: 700 }, narrow), [220, 356], 'the panes can trade width');
});

test('pane resize: corrupt, out-of-range and blocked storage are ignored', async () => {
  const before = localStorage.getItem(PANE_STORAGE_KEY);
  const real = globalThis.localStorage;
  try {
    for (const raw of ['not json', 'null', '[]', '{"files":"300","agent":9000}', '{"files":10}']) {
      real.setItem(PANE_STORAGE_KEY, raw);
      eq(readPaneWidths(), {}, raw);
    }
    real.setItem(PANE_STORAGE_KEY, '{"files":300,"agent":1}');
    eq(readPaneWidths(), { files: 300 }, 'each pane is validated on its own');
    savePaneWidths({ agent: 500 });
    eq(readPaneWidths(), { agent: 500 }, 'round trip');
    Object.defineProperty(globalThis, 'localStorage', { get() { throw new Error('blocked'); }, configurable: true });
    eq(readPaneWidths(), {}, 'blocked read');
    savePaneWidths({ agent: 600 });
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: real, configurable: true });
    if (before === null) real.removeItem(PANE_STORAGE_KEY);
    else real.setItem(PANE_STORAGE_KEY, before);
  }
});

// ---------- theme ----------
// Resolves the real custom properties of one theme in an isolated document, so this page keeps its own style.
async function palette(theme: 'light' | 'dark') {
  const frame = document.createElement('iframe');
  frame.hidden = true;
  document.body.append(frame);
  const page = frame.contentDocument!;
  page.documentElement.dataset.theme = theme;
  const style = page.createElement('style');
  // ?raw keeps the file's byte order mark, which would spoil the first rule.
  style.textContent = workspaceCss.replace(/^\uFEFF/, '');
  page.head.append(style);
  const probe = page.createElement('div');
  page.body.append(probe);
  const color = (name: string) => {
    ok(frame.contentWindow!.getComputedStyle(page.documentElement).getPropertyValue(`--${name}`).trim(), `--${name} is defined`);
    probe.style.color = `var(--${name})`;
    const [r, g, b, a = 1] = frame.contentWindow!.getComputedStyle(probe).color.match(/[\d.]+/g)!.map(Number);
    return { r: r!, g: g!, b: b!, a };
  };
  return { color, remove: () => frame.remove() };
}
type Rgba = { r: number; g: number; b: number; a: number };
const over = (top: Rgba, under: Rgba, alpha = top.a): Rgba => ({
  r: top.r * alpha + under.r * (1 - alpha), g: top.g * alpha + under.g * (1 - alpha), b: top.b * alpha + under.b * (1 - alpha), a: 1,
});
function contrast(a: Rgba, b: Rgba) {
  const luminance = ({ r, g, b }: Rgba) => [r, g, b]
    .map((v) => v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high! + 0.05) / (low! + 0.05);
}
const SURFACES = ['background', 'panel', 'panel-muted', 'editor', 'button-hover'];
// [foreground, backgrounds, minimum ratio]: 4.5 for text, 3 for input borders and focus indicators (WCAG AA).
const PAIRS: [string, string[], number][] = [
  ['text', [...SURFACES, 'stage', 'code-selection'], 4.5],
  ['muted', [...SURFACES, 'stage'], 4.5],
  ['accent', ['background', 'panel', 'panel-muted', 'editor'], 4.5],
  ['success', ['panel', 'editor'], 4.5],
  ['warning', ['panel', 'editor'], 4.5],
  ['error', ['panel', 'editor'], 4.5],
  ['ink', ['accent', 'accent-strong'], 4.5],
  ['brand-text', ['brand-bg'], 4.5],
  ['selected-text', ['selected-bg', 'selected-hover-bg'], 4.5],
  ...['keyword', 'number', 'string', 'title', 'comment', 'builtin']
    .map((token): [string, string[], number] => [`syntax-${token}`, ['editor'], 4.5]),
  ['line-number', ['editor'], 4.5],
  ['diff-added-text', ['diff-added-bg'], 4.5],
  ['diff-removed-text', ['diff-removed-bg'], 4.5],
  ['control-border', ['panel', 'panel-muted', 'editor'], 3],
  ['accent', SURFACES, 3],
  ['editor-focus', ['editor'], 3],
  ['panel-focus', ['panel'], 3],
];

for (const theme of ['dark', 'light'] as const) {
  test(`theme: ${theme} palette meets WCAG AA contrast`, async () => {
    const { color, remove } = await palette(theme);
    try {
      const low: string[] = [];
      const check = (label: string, ratio: number, minimum: number) => { if (ratio < minimum) low.push(`${label} ${ratio.toFixed(2)} < ${minimum}`); };
      for (const [front, backs, minimum] of PAIRS) {
        for (const back of backs) check(`${front} on ${back}`, contrast(color(front), color(back)), minimum);
      }
      // The highlighted combo row is translucent over the list; finished todos are drawn at .7 opacity.
      check('text on accent-soft', contrast(color('text'), over(color('accent-soft'), color('panel'))), 4.5);
      check('completed todo', contrast(over(color('text'), color('panel'), 0.7), color('panel')), 4.5);
      eq(low, [], theme);
    } finally { remove(); }
  });
}

test('theme: colours live only in the two palettes, and the pre-paint script matches the header', async () => {
  const rules = workspaceCss.replace(/\/\*[\s\S]*?\*\//g, '').replace(/:root(\[data-theme="light"\])? \{[^}]*\}/g, '')
    .replace(/var\(--backdrop, #[0-9a-f]+\)/g, '');
  const values = [...rules.matchAll(/:\s*([^;{}]+)[;}]/g)].map((match) => match[1]!);
  eq(values.filter((value) => /#[0-9a-f]{3,8}\b|\b(rgba?|hsla?)\(|\b(white|black)\b(?!-)/i.test(value)), [], 'literal colours');
  for (const theme of ['dark', 'light'] as const) {
    const { color, remove } = await palette(theme);
    const { r, g, b } = color('panel');
    remove();
    const hex = '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
    ok(workspaceHtml.includes(`'${hex}'`), `${theme} theme-color ${hex} is in agent-workspace.html`);
  }
});

test('theme: corrupt and blocked storage fall back to System, and a blocked choice still applies', async () => {
  const before = localStorage.getItem(THEME_STORAGE_KEY);
  const themeBefore = document.documentElement.dataset.theme;
  const real = globalThis.localStorage;
  const control = document.createElement('select');
  control.innerHTML = '<option value="system"></option><option value="light"></option><option value="dark"></option>';
  try {
    for (const raw of ['', 'Light', 'null', '{"theme":"dark"}']) {
      real.setItem(THEME_STORAGE_KEY, raw);
      eq(readTheme(), 'system', raw);
    }
    real.setItem(THEME_STORAGE_KEY, 'light');
    eq(readTheme(), 'light', 'stored choice');
    Object.defineProperty(globalThis, 'localStorage', { get() { throw new Error('blocked'); }, configurable: true });
    eq(readTheme(), 'system', 'blocked read');
    initTheme(control);
    control.value = 'dark';
    control.dispatchEvent(new Event('change'));
    eq([control.value, document.documentElement.dataset.theme], ['dark', 'dark'], 'applied without storage');
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: real, configurable: true });
    if (before === null) real.removeItem(THEME_STORAGE_KEY);
    else real.setItem(THEME_STORAGE_KEY, before);
    if (themeBefore === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = themeBefore;
  }
});

// ---------- i18n ----------
const placeholders = (message: Message) => [...new Set((typeof message === 'string' ? message : message.one + message.other)
  .match(/\{\w+\}/g) ?? [])].sort();

test('i18n: both languages have the same placeholders and no empty text', async () => {
  for (const key of Object.keys(DICTIONARIES.en) as Key[]) {
    for (const [name, dictionary] of Object.entries(DICTIONARIES)) {
      const message = dictionary[key];
      ok((typeof message === 'string' ? [message] : [message.one, message.other]).every((text) => text.trim()), `${name} ${key} is empty`);
    }
    eq(placeholders(DICTIONARIES['zh-CN'][key]), placeholders(DICTIONARIES.en[key]), key);
  }
});

test('i18n: every key is used', async () => {
  const sources = import.meta.glob(['./**/*.{ts,tsx}', '!./i18n/en.ts', '!./i18n/zh-CN.ts', '!./wasm/**'], { query: '?raw', import: 'default', eager: true });
  const all = Object.values(sources).join('\n');
  eq(Object.keys(DICTIONARIES.en).filter((key) => !all.includes(`'${key}'`)), [], 'unused keys');
});

test('i18n: Shell.tsx has no hard-coded user-facing text', async () => {
  // Names that are the same in every language.
  const allowed = new Set(['Coding Studio', 'OpenAI', 'Anthropic', 'OpenRouter', 'English', '简体中文', '390 px', '768 px', '1440 px']);
  const markup = shellSource.slice(shellSource.indexOf('export function Shell'));
  const found = [
    // {"text"}, {'text'} and {`text`}
    ...[...markup.matchAll(/\{\s*(["'`])((?:(?!\1).)*)\1\s*\}/g)].map((match) => match[2]!),
    // Text written directly between tags or next to an expression.
    ...[...markup.matchAll(/(?<=[>}])[^<>{}="]+(?=[<{])/g)].map((match) => match[0]),
    // Literal attributes that are read out or shown.
    ...[...markup.matchAll(/\b(?:title|placeholder|aria-label|aria-description|alt|label)=(["'])(.*?)\1/g)].map((match) => match[2]!),
  ].map((text) => text.trim()).filter((text) => /\p{L}/u.test(text) && !allowed.has(text) && !/^\)\s*;?/.test(text));
  eq(found, [], 'move these into src/i18n');
});

test('i18n: the language follows the browser and ignores a corrupt or blocked choice', async () => {
  eq([['zh-TW'], ['zh'], ['fr-FR', 'zh-HK'], ['en-US', 'zh-CN'], ['de-DE'], []].map(matchLocale), ['zh-CN', 'zh-CN', 'zh-CN', 'en', 'en', 'en'], 'matching');
  const real = localStorage;
  const before = real.getItem(LANGUAGE_STORAGE_KEY);
  try {
    real.setItem(LANGUAGE_STORAGE_KEY, 'zh-CN');
    eq(readPreference(), 'zh-CN', 'stored choice');
    real.setItem(LANGUAGE_STORAGE_KEY, '"><script>');
    eq(readPreference(), 'system', 'corrupt choice');
    Object.defineProperty(globalThis, 'localStorage', { get() { throw new Error('blocked'); }, configurable: true });
    eq(readPreference(), 'system', 'blocked storage');
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { value: real, configurable: true });
    if (before === null) real.removeItem(LANGUAGE_STORAGE_KEY);
    else real.setItem(LANGUAGE_STORAGE_KEY, before);
  }
});

test('i18n: errors stay English in message and are translated only for display', async () => {
  let caught: unknown;
  try { normalizePath('../x'); } catch (error) { caught = error; }
  ok(caught instanceof VfsError && caught.message === 'path traversal ("..") is not allowed', 'English message for the model and the log');
  eq(errorText(caught), caught.message, 'English display');
  eq(errorText(new Error('raw')), 'raw', 'untranslated errors pass through');
});

// ---------- app updates ----------
test('updates: the plan follows the builds of the page, the active worker and the waiting worker', async () => {
  const one = { version: '1.0.0', build: 'aaaaaaa' };
  const two = { version: '1.0.1', build: 'bbbbbbb' };
  eq(planUpdate(one, undefined, undefined), 'current', 'no worker yet');
  eq(planUpdate(one, undefined, one), 'current', 'first install is not an update');
  eq(planUpdate(one, one, undefined), 'current', 'same build');
  eq(planUpdate(one, one, two), 'ready', 'new version waiting');
  eq(planUpdate(one, one, null), 'ready', 'waiting build unknown');
  eq(planUpdate(two, null, two), 'activate', 'page already runs the waiting build (old worker upgrade)');
  eq(planUpdate(two, null, undefined), 'current', 'old worker says nothing');
  eq(planUpdate(one, two, undefined), 'applied', 'another tab applied an update');
});

test('updates: an unusable saved place is ignored', async () => {
  for (const raw of [null, '{', '5', '"a"', 'null', '[1]']) eq(readPlace(raw), null, String(raw));
  eq(readPlace('{"from":"1"}'), { from: '1' }, 'a saved place');
});

test('updates: Update never reloads over an agent run or an unsaved draft', async () => {
  let reason: ReturnType<Busy> = 'working';
  let activations = 0;
  let reloads = 0;
  let during: ReturnType<Busy> = null;
  let succeeds = true;
  const steps = {
    busy: () => reason,
    activate: async () => { activations++; reason = during; return succeeds; },
    reload: () => { reloads++; },
  };
  for (const blocked of ['working', 'draft', 'request'] as const) {
    reason = blocked;
    eq(await applyUpdate(steps), blocked, 'blocked with its reason');
  }
  eq([activations, reloads], [0, 0], 'nothing was activated or reloaded');
  reason = null;
  during = 'working';
  eq(await applyUpdate(steps), 'applied', 'a run started during activation');
  eq(reloads, 0, 'no reload over the new run');
  reason = during = null;
  succeeds = false;
  eq(await applyUpdate(steps), 'failed', 'activation failure is reported');
  eq(reloads, 0, 'no reload after a failure');
  succeeds = true;
  eq(await applyUpdate(steps), 'reloading', 'applies');
  eq(reloads, 1, 'reloads once');
});

test('credentials: only keys a reload would lose count as unsaved', async () => {
  const entry = { key: 'example-secret', model: 'm' };
  const device = new Credentials();
  device.initialize({ save: async () => {}, forgetAll: async () => {} }, new Map([['a', entry]]), ['b']);
  eq(device.hasUnsaved, false, 'saved keys beside an unreadable row');
  const memory = new Credentials();
  await memory.remember('a', entry);
  eq(memory.hasUnsaved, true, 'tab-only key');
  await memory.remember('a', { key: '', model: 'm' });
  eq(memory.hasUnsaved, false, 'no key typed');
});

test('updates: an automatic update waits until the tab is idle', async () => {
  const idle = { work: null, dialog: false, unsavedKey: false, visible: true, inFrame: false, sinceInput: Infinity };
  eq(autoBlocker(idle), null, 'fresh load without interaction');
  eq(autoBlocker({ ...idle, work: 'working' }), 'working', 'agent run, approval or file operation');
  eq(autoBlocker({ ...idle, dialog: true }), 'dialog', 'open dialog');
  eq(autoBlocker({ ...idle, unsavedKey: true }), 'key', 'key kept only in this tab');
  eq(autoBlocker({ ...idle, sinceInput: 59_000 }), 'recent-input', 'recently used');
  eq(autoBlocker({ ...idle, sinceInput: 60_000 }), null, 'quiet for a minute');
  eq(autoBlocker({ ...idle, sinceInput: 0, visible: false }), null, 'hidden tab is idle at once');
  eq(autoBlocker({ ...idle, work: 'draft', visible: false }), 'draft', 'hidden tab with a draft is not');
  eq(autoBlocker({ ...idle, inFrame: true }), 'recent-input', 'the preview frame has focus');
  eq(autoBlocker({ ...idle, inFrame: true, visible: false }), null, 'focus in a hidden tab does not count');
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
