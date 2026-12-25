// Browser test suite for the session event log host side (src/session/*).
// Results are written to #result as JSON and to document.title (read by scripts/headless-run.mjs).
import type { AgentEvent } from '@earendil-works/pi-agent-core';
import { changedFilesNote } from './agent/prompt';
import { SessionDb, SessionLogError } from './session/db';
import { makeRecorder, newSession, openSession, type SessionEngine } from './session/open';
import { PiEventLogger } from './session/pi-events';
import { redactLogged, redactValue, SessionRecorder } from './session/recorder';
import { SESSION_FORMAT_VERSION, type DeriveResult, type LogEvent, type RepairResult, type ValidateResult } from './session/types';
import { WasmTools } from './tools/worker-client';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error('assertion failed: ' + msg);
}
// Key order is not part of JSON equality: the Rust engine writes object keys sorted.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0)) : v);
}
function eq<T>(a: T, b: T, msg: string) {
  if (canonical(a) !== canonical(b)) throw new Error(`${msg}: expected ${canonical(b)}, got ${canonical(a)}`);
}
async function rejectsWith(code: string, p: Promise<unknown>, msg: string) {
  try {
    await p;
  } catch (e) {
    if (e instanceof SessionLogError && e.code === code) return;
    throw new Error(`${msg}: expected ${code}, got ${e instanceof SessionLogError ? e.code : String(e)}`);
  }
  throw new Error(`${msg}: expected ${code}, but it succeeded`);
}

class Skip extends Error {}
interface Ctx { db: SessionDb; name: string; ws: string }
const tests: { name: string; fn: (c: Ctx) => Promise<void>; engine?: boolean }[] = [];
const test = (name: string, fn: (c: Ctx) => Promise<void>) => tests.push({ name, fn });
const engineTest = (name: string, fn: (c: Ctx) => Promise<void>) => tests.push({ name: 'engine: ' + name, fn, engine: true });

// ---------- helpers ----------
const user = (text: string) => ({ role: 'user' as const, content: text, timestamp: 1 });
const asst = (content: unknown[], stopReason = 'stop') => ({ role: 'assistant' as const, content, stopReason, timestamp: 2 });
const toolResult = (id: string, text: string) => ({ role: 'toolResult' as const, toolCallId: id, toolName: 'read_file', content: [{ type: 'text', text }], isError: false, timestamp: 3 });
const newRecorder = (db: SessionDb, id: string, nextSeq = 2, secrets: string[] = []) => new SessionRecorder({ db, sessionId: id, nextSeq, secrets: () => secrets, now: () => 1000 });
const ev = (e: unknown) => e as AgentEvent;
const types = (events: LogEvent[]) => events.map((e) => e.type);
const asked = (seq: number, time: number, content: string) => ({ seq, type: 'user/message', time, data: { message: { role: 'user', content, timestamp: time } } }) as unknown as LogEvent;

/** Runs `fn` while no event of session `id` can be read. The requests fail for real, so one that nobody handles aborts its transaction. */
async function withUnreadable(id: string, fn: () => Promise<void>): Promise<void> {
  const { transaction } = IDBDatabase.prototype;
  const { openCursor, getAll } = IDBObjectStore.prototype;
  // Every session has a first event, so adding it once more is an error.
  const failing = (store: IDBObjectStore, range: unknown): IDBRequest | undefined => range instanceof IDBKeyRange && (range.lower as unknown[])[0] === id
    ? store.add({ sessionId: id, seq: 1 }) : undefined;
  IDBDatabase.prototype.transaction = function (stores, _mode, options) { return transaction.call(this, stores, 'readwrite', options); };
  IDBObjectStore.prototype.openCursor = function (range, direction) { return failing(this, range) ?? openCursor.call(this, range, direction); };
  IDBObjectStore.prototype.getAll = function (range, count) { return failing(this, range) ?? getAll.call(this, range as IDBKeyRange, count); };
  try {
    await fn();
  } finally {
    Object.assign(IDBDatabase.prototype, { transaction });
    Object.assign(IDBObjectStore.prototype, { openCursor, getAll });
  }
}

/** Feeds a normal tool run to the logger: one step with a tool call, then a final step. */
async function normalRun(logger: PiEventLogger) {
  const call = { type: 'toolCall', id: 'c1', name: 'read_file', arguments: { path: 'a.txt' } };
  const a1 = asst([call], 'toolUse');
  const tr = toolResult('c1', 'hello');
  const a2 = asst([{ type: 'text', text: 'done' }]);
  const u = user('read a.txt');
  for (const e of [
    { type: 'agent_start' }, { type: 'turn_start' },
    { type: 'message_start', message: u }, { type: 'message_end', message: u },
    { type: 'message_start', message: a1 }, { type: 'message_update', message: a1 }, { type: 'message_end', message: a1 },
    { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read_file', args: {} },
    { type: 'tool_execution_update', toolCallId: 'c1', toolName: 'read_file', args: {}, partialResult: {} },
    { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'read_file', result: {}, isError: false },
    { type: 'message_start', message: tr }, { type: 'message_end', message: tr },
    { type: 'turn_end', message: a1, toolResults: [tr] },
    { type: 'turn_start' }, { type: 'message_end', message: a2 }, { type: 'turn_end', message: a2, toolResults: [] },
    { type: 'agent_end', messages: [] },
  ]) await logger.handle(ev(e));
  return { messages: [u, a1, tr, a2] };
}

// Minimal engine for tests that must not need the Rust one: validates only seq contiguity.
function stubEngine(opts: { repair?: (events: LogEvent[]) => LogEvent[]; refuse?: boolean } = {}): SessionEngine & { derived: number } {
  const e = {
    derived: 0,
    async sessionValidate(events: LogEvent[]): Promise<ValidateResult> {
      if (opts.refuse) return { ok: false, code: 'UNKNOWN_EVENT', message: 'stub refuses', seq: 1 };
      return { ok: true, count: events.length, nextSeq: events.length + 1 };
    },
    async sessionRepair(events: LogEvent[]): Promise<RepairResult> {
      return { ok: true, append: opts.repair ? opts.repair(events) : [] };
    },
    async sessionDerive(events: LogEvent[]): Promise<DeriveResult> {
      e.derived++;
      return { ok: true, messages: [], turns: [], orphans: [], pendingApprovals: [], open: { turn: false, step: false }, nextSeq: events.length + 1 };
    },
  };
  return e;
}

// ---------- db ----------
test('db: createSession writes the session and its session/start event together', async ({ db, ws }) => {
  const info = await db.createSession(ws, 500);
  eq(info.workspaceId, ws, 'workspace');
  eq(info.createdAt, 500, 'createdAt');
  const events = await db.loadEvents(info.id);
  eq(events, [{ seq: 1, type: 'session/start', time: 500, data: { format: SESSION_FORMAT_VERSION, workspaceId: ws } }], 'start event, no sessionId field');
});

test('db: latestSession picks the last used one of the workspace only', async ({ db, ws }) => {
  assert((await db.latestSession(ws)) === undefined, 'none yet');
  await db.createSession(ws, 100);
  const newer = await db.createSession(ws, 300);
  await db.createSession(ws, 200);
  await db.createSession('other-' + ws, 999);
  eq((await db.latestSession(ws))?.id, newer.id, 'latest');
  const [, , oldest] = await db.sessionsOf(ws);
  await db.append(oldest!.id, { seq: 2, type: 'step/start', time: 400, data: {} });
  eq((await db.latestSession(ws))?.id, oldest!.id, 'an older one that was used since');
});

test('db: conversationsOf lists the sessions with a request, last used first, by their first request', async ({ db, ws }) => {
  const older = await db.createSession(ws, 1);
  const newer = await db.createSession(ws, 2);
  await db.createSession(ws, 3); // nobody wrote in it
  await db.append(newer.id, asked(2, 10, 'second'));
  await db.append(older.id, { seq: 2, type: 'step/start', time: 5, data: {} });
  await db.append(older.id, asked(3, 6, 'first'));
  await db.append(older.id, asked(4, 20, 'more'));
  const other = await db.createSession(`${ws}-other`, 9);
  await db.append(other.id, asked(2, 30, 'elsewhere'));
  const list = (await db.conversationsOf(ws)).map(({ id, usedAt, firstMessage }) => [id, usedAt, (firstMessage as { content?: unknown }).content]);
  eq(list, [[older.id, 20, 'first'], [newer.id, 10, 'second']], 'list');
});

test('db: a session that cannot be read does not hide the others', async ({ db, ws }) => {
  const damaged = await db.createSession(ws, 5);
  const good = await db.createSession(ws, 1);
  for (const { id } of [damaged, good]) await db.append(id, asked(2, 10, 'hello'));
  await withUnreadable(damaged.id, async () => {
    eq((await db.sessionsOf(ws)).map(({ id, usedAt }) => [id, usedAt]), [[good.id, 10], [damaged.id, 5]], 'sessions');
    eq((await db.conversationsOf(ws)).map(({ id }) => id), [good.id], 'conversations');
  });
  eq((await db.conversationsOf(ws)).length, 2, 'nothing was changed');
});

test('db: loadEvents removes a key that was saved after it was logged; the log stays as it was', async ({ db, name, ws }) => {
  const info = await db.createSession(ws, 1);
  await db.append(info.id, asked(2, 2, 'ask with sk-late-1234'));
  let keys = ['sk-late-1234'];
  const reader = await SessionDb.open(name, (data) => redactLogged(data, keys));
  try {
    eq((await reader.loadEvents(info.id))[1], asked(2, 2, 'ask with [redacted]'), 'read with the key');
    keys = ['a', 'ask', 'user']; // one that is being typed is found in ordinary words
    eq((await reader.loadEvents(info.id))[1], asked(2, 2, 'ask with sk-late-1234'), 'read without it');
  } finally {
    reader.close();
  }
});

test('db: loadEvents orders by seq and isolates sessions', async ({ db, ws }) => {
  const a = await db.createSession(ws, 1);
  const b = await db.createSession(ws, 2);
  for (const seq of [10, 3, 2, 11]) await db.append(a.id, { seq, type: 'step/start', time: seq, data: {} } as LogEvent);
  await db.append(b.id, { seq: 2, type: 'step/start', time: 2, data: {} });
  eq((await db.loadEvents(a.id)).map((e) => e.seq), [1, 2, 3, 10, 11], 'ordered numerically');
  eq((await db.loadEvents(b.id)).map((e) => e.seq), [1, 2], 'isolated');
});

test('db: a duplicate seq fails with CONFLICT and writes nothing', async ({ db, ws }) => {
  const info = await db.createSession(ws, 1);
  await db.append(info.id, { seq: 2, type: 'step/start', time: 2, data: {} });
  await rejectsWith('CONFLICT', db.append(info.id, { seq: 2, type: 'step/end', time: 3, data: {} }), 'duplicate');
  const events = await db.loadEvents(info.id);
  eq(types(events), ['session/start', 'step/start'], 'original kept');
});

test('db: deleteSessions removes the sessions and their events, and no others', async ({ db, ws }) => {
  const [first, kept, last] = [await db.createSession(ws, 1), await db.createSession(ws, 2), await db.createSession(ws, 3)];
  await db.deleteSessions([first.id, last.id]);
  eq([await db.loadEvents(first.id), await db.loadEvents(last.id)], [[], []], 'events gone');
  eq((await db.sessionsOf(ws)).map(({ id }) => id), [kept.id], 'sessions gone');
  eq((await db.loadEvents(kept.id)).length, 1, 'the other keeps its events');
});

// ---------- recorder ----------
test('recorder: 50 concurrent record() calls are stored in call order', async ({ db, ws }) => {
  const info = await db.createSession(ws, 1);
  const rec = newRecorder(db, info.id);
  const writes = Array.from({ length: 50 }, (_, i) => rec.record({ type: 'user/message', data: { message: user('m' + i) } }));
  await Promise.all(writes);
  await rec.flush();
  const events = await db.loadEvents(info.id);
  eq(events.length, 51, 'count');
  eq(events.map((e) => e.seq), Array.from({ length: 51 }, (_, i) => i + 1), 'contiguous seq');
  eq(events.slice(1).map((event) => {
    if (event.type !== 'user/message') throw new Error('expected user/message, got ' + event.type);
    return event.data.message.content;
  }), Array.from({ length: 50 }, (_, i) => 'm' + i), 'order');
  eq(rec.nextSeq, 52, 'nextSeq');
});

test('recorder: a failed append latches; nothing more is written', async ({ db, ws }) => {
  const info = await db.createSession(ws, 1);
  let calls = 0;
  const flaky = { append: async (id: string, e: LogEvent) => { if (++calls === 2) throw new SessionLogError('IO', 'injected'); return db.append(id, e); } };
  const rec = new SessionRecorder({ db: flaky, sessionId: info.id, nextSeq: 2, secrets: () => [] });
  const w1 = rec.record({ type: 'step/start', data: {} });
  const w2 = rec.record({ type: 'step/end', data: {} });
  const w3 = rec.record({ type: 'step/start', data: {} });
  await w1;
  await rejectsWith('IO', w2, 'second write fails');
  await rejectsWith('IO', w3, 'queued write is dropped');
  await rejectsWith('IO', rec.record({ type: 'step/end', data: {} }), 'later record rejects');
  await rejectsWith('IO', rec.flush(), 'flush rejects');
  assert(rec.failure?.code === 'IO', 'failure exposed');
  eq(types(await db.loadEvents(info.id)), ['session/start', 'step/start'], 'only the first write landed');
});

test('recorder: secrets are redacted (plain, nested, quote and backslash)', async ({ db, ws }) => {
  const info = await db.createSession(ws, 1);
  const tricky = 'sk-a"b\\c';
  const rec = newRecorder(db, info.id, 2, ['sk-plain-123', tricky, '']);
  await rec.record({ type: 'user/message', data: { message: user('my key is sk-plain-123 ok') } });
  await rec.record({ type: 'tool/result', data: { message: { ...toolResult('c1', 'x'), content: [{ type: 'text', text: 'out: sk-plain-123 and ' + tricky }], details: { nested: { deep: ['sk-plain-123'] } } } } });
  const events = await db.loadEvents(info.id);
  const raw = JSON.stringify(events);
  assert(!raw.includes('sk-plain-123'), 'plain secret stored');
  assert(!raw.includes('a"b'), 'quoted secret stored');
  assert(!raw.includes('a\\"b'), 'escaped secret stored');
  const userEvent = events[1]!;
  assert(userEvent.type === 'user/message', 'user event stored');
  eq(userEvent.data.message.content, 'my key is [redacted] ok', 'user message otherwise unchanged');
  const toolEvent = events[2]!;
  assert(toolEvent.type === 'tool/result', 'tool result stored');
  eq(toolEvent.data, { message: { ...toolResult('c1', 'x'), content: [{ type: 'text', text: 'out: [redacted] and [redacted]' }], details: { nested: { deep: ['[redacted]'] } } } }, 'tool result otherwise unchanged');
});

test('export: redaction preserves numeric fields and valid JSON', async () => {
  const payload = { seq: 123, time: 1234, nested: ['key 123', 'a"b'] };
  const json = JSON.stringify(redactValue(payload, ['123', 'a"b']));
  eq(JSON.parse(json), { seq: 123, time: 1234, nested: ['key [redacted]', '[redacted]'] }, 'export round trip');
  eq(payload.nested[0], 'key 123', 'source untouched');
});

test('recorder: a numeric secret redacts string values without corrupting envelope fields', async ({ db, ws }) => {
  const info = await db.createSession(ws, 1);
  const rec = newRecorder(db, info.id, 2, ['1']);
  await rec.record({ type: 'user/message', data: { message: user('value 1 and 1') } });
  const event = (await db.loadEvents(info.id))[1]!;
  eq(event.seq, 2, 'seq preserved');
  eq(event.time, 1000, 'timestamp preserved');
  assert(event.type === 'user/message', 'type preserved');
  eq(event.data.message.content, 'value [redacted] and [redacted]', 'string content redacted');
  eq(event.data.message.timestamp, 1, 'numeric message field preserved');
});

// ---------- PiEventLogger ----------
test('logger: a normal tool run maps to the expected events', async ({ db, ws }) => {
  const info = await db.createSession(ws, 1);
  const logger = new PiEventLogger(newRecorder(db, info.id), { mode: 'code', provider: 'p', model: 'm' });
  await normalRun(logger);
  await logger.endTurn('completed');
  const events = await db.loadEvents(info.id);
  eq(types(events), ['session/start', 'turn/start', 'step/start', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'step/end', 'step/start', 'assistant/message', 'step/end', 'turn/end'], 'sequence');
  eq(events[1]!.data, { mode: 'code', provider: 'p', model: 'm' }, 'turn/start data');
  eq(events[5]!.data, { toolCallId: 'c1', name: 'read_file' }, 'tool/call data');
  eq(events[11]!.data, { reason: 'completed' }, 'turn/end reason');
});

test('logger: an assistant message with stopReason error or aborted is an attempt', async ({ db, ws }) => {
  const info = await db.createSession(ws, 1);
  const logger = new PiEventLogger(newRecorder(db, info.id), { mode: 'ask', provider: 'p', model: 'm' });
  for (const e of [{ type: 'agent_start' }, { type: 'turn_start' }, { type: 'message_end', message: asst([], 'error') }, { type: 'message_end', message: asst([], 'aborted') }, { type: 'message_end', message: asst([], 'length') }]) await logger.handle(ev(e));
  eq(types(await db.loadEvents(info.id)).slice(3), ['assistant/attempt', 'assistant/attempt', 'assistant/message'], 'attempts');
});

test('logger: a run failure without turn_start still nests (step opened implicitly)', async ({ db, ws }) => {
  const info = await db.createSession(ws, 1);
  const logger = new PiEventLogger(newRecorder(db, info.id), { mode: 'ask', provider: 'p', model: 'm' });
  const failed = asst([], 'error');
  for (const e of [{ type: 'agent_start' }, { type: 'message_end', message: failed }, { type: 'turn_end', message: failed, toolResults: [] }, { type: 'agent_end', messages: [] }]) await logger.handle(ev(e));
  await logger.endTurn('error');
  eq(types(await db.loadEvents(info.id)), ['session/start', 'turn/start', 'step/start', 'assistant/attempt', 'step/end', 'turn/end'], 'nesting');
});

test('logger: endTurn closes an open step and turn, and is idempotent', async ({ db, ws }) => {
  const info = await db.createSession(ws, 1);
  const logger = new PiEventLogger(newRecorder(db, info.id), { mode: 'plan', provider: 'p', model: 'm' });
  await logger.handle(ev({ type: 'agent_start' }));
  await logger.handle(ev({ type: 'turn_start' }));
  await logger.endTurn('aborted');
  await logger.endTurn('aborted');
  await logger.endTurn('error');
  const events = await db.loadEvents(info.id);
  eq(types(events), ['session/start', 'turn/start', 'step/start', 'step/end', 'turn/end'], 'closed once');
  eq(events[4]!.data, { reason: 'aborted' }, 'first reason wins');
});

test('logger: approvals, leading system message and messages are plain JSON', async ({ db, ws }) => {
  const info = await db.createSession(ws, 1);
  const logger = new PiEventLogger(newRecorder(db, info.id), { mode: 'code', provider: 'p', model: 'm' });
  await logger.logLeadingSystem({ role: 'system', content: 'be good', skipped: undefined });
  await logger.handle(ev({ type: 'agent_start' }));
  await logger.handle(ev({ type: 'turn_start' }));
  await logger.approvalAsked({ id: 'ap1', tool: 'apply_patch', argsHash: 'h', revision: 4, summary: 's' });
  await logger.approvalDecided('ap1', 'allowed-once');
  const events = await db.loadEvents(info.id);
  eq(types(events), ['session/start', 'system/message', 'turn/start', 'step/start', 'approval/asked', 'approval/decided'], 'sequence');
  eq(events[1]!.data, { message: { role: 'system', content: 'be good' } }, 'system message');
  eq(events[4]!.data, { approvalId: 'ap1', tool: 'apply_patch', argsHash: 'h', revision: 4, summary: 's' }, 'asked');
  eq(events[5]!.data, { approvalId: 'ap1', outcome: 'allowed-once' }, 'decided');
});

// ---------- openSession with a stub engine ----------
test('open: no session yet creates one, derives and returns nextSeq', async ({ db, ws }) => {
  const engine = stubEngine();
  const opened = await openSession({ db, engine, workspaceId: ws, now: 77 });
  assert(opened.status === 'open', 'open');
  eq(opened.events.length, 1, 'only session/start');
  eq(opened.nextSeq, 2, 'nextSeq');
  eq(opened.info.createdAt, 77, 'createdAt');
  const rec = makeRecorder(opened, db, () => []);
  await rec.record({ type: 'turn/start', data: { mode: 'ask', provider: 'p', model: 'm' } });
  eq((await db.loadEvents(opened.info.id)).map((e) => e.seq), [1, 2], 'recorder continues the log');
});

test('open: a refused session writes nothing', async ({ db, ws }) => {
  const info = await db.createSession(ws, 1);
  const engine = stubEngine({ refuse: true, repair: () => { throw new Error('repair must not run'); } });
  const opened = await openSession({ db, engine, workspaceId: ws, now: 9 });
  assert(opened.status === 'refused', 'refused');
  eq(opened.error.code, 'UNKNOWN_EVENT', 'engine error returned');
  eq(opened.info.id, info.id, 'same session');
  eq((await db.loadEvents(info.id)).length, 1, 'nothing written');
  assert(engine.derived === 0, 'derive not called');
});

test('open: repair events are appended in order and the log is reloaded', async ({ db, ws }) => {
  const info = await db.createSession(ws, 1);
  const engine = stubEngine({
    repair: (events): LogEvent[] => [
      { seq: events.length + 1, type: 'step/end', time: 5, data: {} },
      { seq: events.length + 2, type: 'turn/end', time: 5, data: { reason: 'interrupted' } },
    ],
  });
  const opened = await openSession({ db, engine, workspaceId: ws, now: 5 });
  assert(opened.status === 'open', 'open');
  eq(types(opened.events), ['session/start', 'step/end', 'turn/end'], 'reloaded events include repair');
  eq(types(await db.loadEvents(info.id)), ['session/start', 'step/end', 'turn/end'], 'stored in order');
  eq(opened.nextSeq, 4, 'nextSeq after repair');
});

test('open: newSession creates a fresh session that becomes the latest', async ({ db, ws }) => {
  const first = await db.createSession(ws, 1);
  const fresh = await newSession({ db, workspaceId: ws, now: 50 });
  assert(fresh.id !== first.id, 'different id');
  eq((await db.latestSession(ws))?.id, fresh.id, 'latest');
  eq((await db.loadEvents(fresh.id)).length, 1, 'only session/start');
});

test('open: a tab gets its own session back, else the newest, and never one that another tab owns', async ({ db, ws }) => {
  const own = await db.createSession(ws, 1);
  const newest = await db.createSession(ws, 2);
  const ok = { ok: true } as never;
  const engine: SessionEngine = { sessionValidate: async () => ok, sessionRepair: async () => ({ ok: true, append: [] }) as never, sessionDerive: async () => ok };
  const open = async (prefer?: string, owned: string[] = []) => (await openSession({ db, engine, workspaceId: ws, now: 3, prefer, claim: async (id) => !owned.includes(id) })).info.id;
  eq([await open(own.id), await open(), await open('gone')], [own.id, newest.id, newest.id], 'which session opens');
  const other = await db.createSession(`${ws}-other`, 9);
  eq(await open(other.id), newest.id, 'not a session of another workspace');
  const fresh = await open(own.id, [own.id]);
  assert(![own.id, newest.id].includes(fresh), 'a copy of the tab starts its own');
});

test('open: a tab without a session gets the last conversation that can be read, also when an empty session is newer', async ({ db, ws }) => {
  const older = await db.createSession(ws, 1);
  const last = await db.createSession(ws, 2);
  await db.append(older.id, asked(2, 10, 'older'));
  await db.append(last.id, asked(2, 20, 'last'));
  await db.createSession(ws, 30); // nobody wrote in it
  const open = async (workspaceId: string, prefer?: string) => (await openSession({ db, engine: stubEngine(), workspaceId, now: 40, prefer })).info.id;
  eq(await open(ws), last.id, 'the last conversation');
  await withUnreadable(last.id, async () => {
    eq(await open(ws), older.id, 'the one before it');
    const asWanted = await open(ws, last.id).then(() => 'opened', () => 'failed');
    eq(asWanted, 'failed', 'one that was asked for is not replaced by another');
  });
  const only = await db.createSession(`${ws}-other`, 1);
  await db.append(only.id, asked(2, 10, 'only'));
  await withUnreadable(only.id, async () => {
    assert(await open(`${ws}-other`) !== only.id, 'a new session when none can be read');
  });
});

test('prompt: the model is told once that files changed since it last saw them', async () => {
  const result = (data: object) => ({ type: 'tool/result', data: { message: toolResult('c1', JSON.stringify(data)) } }) as unknown as LogEvent;
  const system = (content: string) => ({ type: 'system/message', data: { message: { role: 'system', content } } }) as unknown as LogEvent;
  const failed = result({ ok: false, code: 'NOT_FOUND' });
  eq(changedFilesNote([asked(2, 1, 'hello'), failed], 5), undefined, 'it has seen no files');
  eq(changedFilesNote([result({ revision: 3 }), result({ revision: 5 }), failed], 5), undefined, 'nothing changed');
  const note = changedFilesNote([result({ revision: 5 }), result({ revision: 3 }), failed], 5);
  assert(note?.includes('now at revision 5') && note.includes('read a file again'), 'files changed: ' + note);
  const told = [result({ revision: 3 }), system(`Mode changed.\n\n${note}`), asked(3, 2, 'hello')];
  eq(changedFilesNote(told, 5), undefined, 'it knows');
  assert(changedFilesNote(told, 6)?.includes('now at revision 6'), 'and they changed again');
});

// ---------- real engine ----------
// These need WasmTools.sessionValidate/sessionDerive/sessionRepair (the Rust engine worker). Without them they are reported as skipped.
const wasm = new WasmTools();
const realEngine = wasm as unknown as Partial<SessionEngine>;
const engineAvailable = typeof realEngine.sessionValidate === 'function' && typeof realEngine.sessionDerive === 'function' && typeof realEngine.sessionRepair === 'function';
const engine = () => {
  if (!engineAvailable) throw new Skip('skipped: engine not available');
  return wasm as unknown as SessionEngine;
};

// The same fixture files drive `cargo test`, so the native and WASM builds cannot drift apart.
const fixtureFiles = import.meta.glob('../crates/studio-core/tests/fixtures/session/*.json', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
for (const name of ['basic-turn', 'crashed-mid-tool', 'with-attempt-and-ignorable', 'compaction']) {
  engineTest(`fixture ${name}: WASM derive and repair equal the shared expected output`, async () => {
    const eng = engine();
    const load = (suffix: string) => JSON.parse(fixtureFiles[`../crates/studio-core/tests/fixtures/session/${name}.${suffix}.json`]!);
    const events = load('events');
    eq(await eng.sessionDerive(events), load('derive'), 'derive');
    eq(await eng.sessionRepair(events, 1766000000000), load('repair'), 'repair');
  });
}

engineTest('a normal log derives to the messages that were run (attempts excluded)', async ({ db, ws }) => {
  const eng = engine();
  const info = await db.createSession(ws, 1);
  const logger = new PiEventLogger(newRecorder(db, info.id), { mode: 'code', provider: 'p', model: 'm' });
  const { messages } = await normalRun(logger);
  await logger.handle(ev({ type: 'turn_start' }));
  await logger.handle(ev({ type: 'message_end', message: asst([], 'error') }));
  await logger.endTurn('completed');
  const events = await db.loadEvents(info.id);
  const valid = await eng.sessionValidate(events);
  assert(valid.ok, 'valid: ' + JSON.stringify(valid));
  const derived = await eng.sessionDerive(events);
  assert(derived.ok, 'derive ok');
  eq(derived.messages, JSON.parse(JSON.stringify(messages)), 'derived messages');
  eq(derived.open, { turn: false, step: false }, 'closed');
  eq(derived.turns[0]!.reason, 'completed', 'turn reason');
});

engineTest('a crash mid-tool is repaired on open, once', async ({ db, ws }) => {
  const eng = engine();
  const info = await db.createSession(ws, 1);
  const logger = new PiEventLogger(newRecorder(db, info.id), { mode: 'code', provider: 'p', model: 'm' });
  const a1 = asst([{ type: 'toolCall', id: 'c1', name: 'apply_patch', arguments: {} }], 'toolUse');
  for (const e of [
    { type: 'agent_start' }, { type: 'turn_start' }, { type: 'message_end', message: user('go') }, { type: 'message_end', message: a1 },
    { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'apply_patch', args: {} },
  ]) await logger.handle(ev(e));
  await logger.approvalAsked({ id: 'ap1', tool: 'apply_patch', argsHash: 'h', revision: 1, summary: 's' });
  // no endTurn: the tab "crashes" here

  const opened = await openSession({ db, engine: eng, workspaceId: ws, now: 99 });
  assert(opened.status === 'open', 'open: ' + JSON.stringify(opened));
  eq(opened.derived.turns[0]!.reason, 'interrupted', 'turn reason');
  eq(opened.derived.pendingApprovals, [], 'no pending approvals');
  eq(opened.derived.orphans, [], 'no orphans');
  const last = opened.derived.messages[opened.derived.messages.length - 1] as { role: string; toolCallId?: string; details?: { code?: string } };
  eq(last.role, 'toolResult', 'last message is a tool result');
  eq(last.toolCallId, 'c1', 'for the open call');
  eq(last.details?.code, 'TOOL_OUTCOME_UNKNOWN', 'synthetic outcome code');
  const count = (await db.loadEvents(info.id)).length;

  const again = await openSession({ db, engine: eng, workspaceId: ws, now: 100 });
  assert(again.status === 'open', 'reopen');
  eq((await db.loadEvents(info.id)).length, count, 'second open appends nothing');
});

engineTest('an unknown non-ignorable event type is refused and nothing is written', async ({ db, ws }) => {
  const eng = engine();
  const info = await db.createSession(ws, 1);
  await db.append(info.id, { seq: 2, type: 'future/thing', time: 2, data: {} } as unknown as LogEvent);
  const opened = await openSession({ db, engine: eng, workspaceId: ws, now: 3 });
  assert(opened.status === 'refused', 'refused');
  eq(opened.error.code, 'UNKNOWN_EVENT', 'code');
  eq((await db.loadEvents(info.id)).length, 2, 'nothing written');
});

engineTest('format 2 is refused as FORMAT_TOO_NEW', async ({ db, ws }) => {
  const eng = engine();
  const raw = await openRaw(db, ws);
  const opened = await openSession({ db, engine: eng, workspaceId: ws, now: 3 });
  assert(opened.status === 'refused', 'refused');
  eq(opened.error.code, 'FORMAT_TOO_NEW', 'code');
  eq((await db.loadEvents(raw)).length, 1, 'nothing written');
});

/** Creates a session whose session/start claims format 2 (db.createSession always writes the current format). */
async function openRaw(db: SessionDb, ws: string): Promise<string> {
  const info = await db.createSession(ws, 10);
  const idb = (db as unknown as { db: IDBDatabase }).db;
  const tx = idb.transaction('events', 'readwrite');
  tx.objectStore('events').put({ sessionId: info.id, seq: 1, type: 'session/start', time: 10, data: { format: 2, workspaceId: ws } });
  await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); });
  return info.id;
}

// ---------- runner ----------
async function main() {
  const results: { name: string; ok: boolean; skipped?: boolean; error?: string; ms: number }[] = [];
  for (const t of tests) {
    const name = 'session-test-' + crypto.randomUUID();
    const t0 = performance.now();
    let db: SessionDb | undefined;
    try {
      db = await SessionDb.open(name);
      await t.fn({ db, name, ws: 'ws-' + crypto.randomUUID() });
      results.push({ name: t.name, ok: true, ms: Math.round(performance.now() - t0) });
    } catch (e) {
      const ms = Math.round(performance.now() - t0);
      if (e instanceof Skip) results.push({ name: t.name, ok: true, skipped: true, error: e.message, ms });
      else results.push({ name: t.name, ok: false, error: String((e as Error)?.message ?? e), ms });
    } finally {
      db?.close();
      await SessionDb.deleteDatabase(name).catch(() => {});
    }
  }
  wasm.dispose();
  const failed = results.filter((r) => !r.ok);
  const skipped = results.filter((r) => r.skipped).length;
  return { passed: failed.length === 0, total: results.length, failedCount: failed.length, skipped, engineAvailable, failed, results };
}

main().then(
  (r) => {
    document.getElementById('result')!.textContent = JSON.stringify(r, null, 2);
    document.title = r.passed ? `SESSION PASS ${r.total - r.skipped}${r.skipped ? ` (+${r.skipped} skipped)` : ''}` : `SESSION FAIL ${r.failedCount}/${r.total}`;
  },
  (e) => {
    document.getElementById('result')!.textContent = 'EXCEPTION: ' + ((e as Error)?.stack ?? e);
    document.title = 'SESSION EXCEPTION';
  },
);
