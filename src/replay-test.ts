// Browser replay tests for Phase F. Each recording runs through the WASM engine and through the real Workspace
// commit path in the browser, without a network or a key. Results go to #result and document.title.
import { MemoryStore } from './vfs/store';
import { Workspace, type Op } from './vfs/workspace';
import { WasmTools } from './tools/worker-client';
import initStudioCore, { patch_apply, patch_validate, search_index_replace_files, search_index_reset, search_index_search } from './wasm/studio_core.js';
import type { ContextParams, LogEvent } from './session/types';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error('assertion failed: ' + msg);
}
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0)) : v);
}
function eq<T>(a: T, b: T, msg: string) {
  if (canonical(a) !== canonical(b)) throw new Error(`${msg}: expected ${canonical(b)}, got ${canonical(a)}`);
}
function textOf(message: unknown): string {
  if (!message || typeof message !== 'object' || !('content' in message)) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((part) => part && typeof part === 'object' && 'type' in part && part.type === 'text' && 'text' in part ? [String(part.text ?? '')] : []).join('');
}
const encoder = new TextEncoder();

type Recording = {
  recording: number;
  name: string;
  workspaceBefore: Record<string, string>;
  events: LogEvent[];
  expect: Record<string, unknown>;
  contextChecks?: { afterSeq: number; params: ContextParams; expect: Record<string, unknown> }[];
};

const files = import.meta.glob('../crates/studio-core/tests/recordings/*.json', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const recordings = Object.entries(files).map(([path, raw]) => {
  const parsed = JSON.parse(raw) as Recording;
  assert(parsed.recording === 1, `${path}: unknown recording format`);
  return parsed;
}).sort((a, b) => a.name.localeCompare(b.name));

async function applyOperation(workspace: Workspace, tool: string, args: Record<string, unknown>) {
  if (tool === 'write_file') {
    await workspace.commit([{ type: 'put', path: String(args.path), bytes: encoder.encode(String(args.content)) }]);
    return;
  }
  if (tool === 'delete_file') {
    await workspace.commit([{ type: 'delete', path: String(args.path) }]);
    return;
  }
  if (tool === 'move_file') {
    await workspace.commit([{ type: 'move', from: String(args.from), to: String(args.to) }]);
    return;
  }
  if (tool === 'propose_patch') {
    const operations = Array.isArray(args.operations) ? args.operations : [];
    const mapped: Op[] = operations.map((raw) => {
      const op = raw as Record<string, unknown>;
      if (op.type === 'put') return { type: 'put', path: String(op.path), bytes: encoder.encode(String(op.content)) };
      if (op.type === 'delete') return { type: 'delete', path: String(op.path) };
      if (op.type === 'move') return { type: 'move', from: String(op.from), to: String(op.to) };
      throw new Error('unknown patch operation: ' + String(op.type));
    });
    if (mapped.length) await workspace.commit(mapped);
  }
}

async function replayWorkspace(recording: Recording, engine: WasmTools): Promise<void> {
  const workspace = await Workspace.open(new MemoryStore(), { workspaceId: 'replay-' + recording.name });
  const before = Object.entries(recording.workspaceBefore).map(([path, content]) => ({ type: 'put' as const, path, bytes: encoder.encode(content) }));
  if (before.length) await workspace.commit(before, { baseRevision: 0 });
  const calls: { id: string; name: string; args: Record<string, unknown> }[] = [];
  let approved = false;
  for (const event of recording.events) {
    if (event.type === 'assistant/message') {
      const message = event.data.message as { content?: unknown };
      if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'toolCall') {
            const call = part as { id: string; name: string; arguments: Record<string, unknown> };
            calls.push({ id: call.id, name: call.name, args: call.arguments });
          }
        }
      }
    } else if (event.type === 'approval/decided') {
      approved = event.data.outcome === 'allowed-once';
    } else if (event.type === 'tool/result') {
      const message = event.data.message as { toolCallId?: unknown; isError?: unknown };
      const id = String(message.toolCallId);
      const at = calls.findIndex((call) => call.id === id);
      assert(at >= 0, `result for unknown call ${id}`);
      const [call] = calls.splice(at, 1);
      const asks = call && ['write_file', 'delete_file', 'move_file', 'propose_patch'].includes(call.name);
      if (message.isError === false && (!asks || approved) && call) await applyOperation(workspace, call.name, call.args);
      if (asks) approved = false;
    }
  }
  const expected = recording.expect.files as Record<string, string> | undefined;
  if (expected) {
    const actual: Record<string, string> = {};
    for (const path of workspace.allPaths()) actual[path] = (await workspace.readText(path)).text;
    eq(actual, expected, 'final workspace tree');
  }
  void engine;
}

async function checkRecording(recording: Recording, engine: WasmTools): Promise<void> {
  const events = recording.events;
  const expect = recording.expect;
  const valid = await engine.sessionValidate(events);
  assert(valid.ok, 'log validates: ' + JSON.stringify(valid));
  const derived = await engine.sessionDerive(events);
  assert(derived.ok, 'log derives: ' + JSON.stringify(derived));
  const messages = derived.messages;
  if (Array.isArray(expect.roles)) eq(messages.map((message) => message.role), expect.roles, 'derived roles');
  eq(derived.turns.length, expect.turns, 'turn count');
  eq(derived.compactions ?? 0, expect.compactions ?? 0, 'compaction count');
  eq(derived.nextSeq, expect.nextSeq, 'next seq');
  const expectedOpen = expect.open as { turn: boolean; step: boolean };
  eq(derived.open.turn, expectedOpen.turn, 'open turn');
  eq(derived.open.step, expectedOpen.step, 'open step');
  if (typeof expect.pendingApprovals === 'number') eq(derived.pendingApprovals.length, expect.pendingApprovals, 'pending approvals');
  if (typeof expect.orphans === 'number') eq(derived.orphans.length, expect.orphans, 'orphans');
  if (typeof expect.lastAssistantText === 'string') {
    const last = [...messages].reverse().find((message) => message.role === 'assistant');
    assert(last, 'last assistant message exists');
    eq(textOf(last), expect.lastAssistantText, 'last assistant text');
  }
  if (typeof expect.firstUserText === 'string') {
    const first = messages.find((message) => message.role === 'user');
    assert(first, 'first user message exists');
    eq(textOf(first), expect.firstUserText, 'first user text');
  }
  for (const check of recording.contextChecks ?? []) {
    const plan = await engine.sessionPlan(events.slice(0, check.afterSeq), check.params);
    assert(plan.ok, 'plan succeeds: ' + JSON.stringify(plan));
    eq(plan.action, check.expect.action, `plan after ${check.afterSeq}: action`);
    if (check.expect.seqs !== undefined) {
      assert(plan.action === 'prune', 'seqs only applies to prune');
      eq(plan.seqs, check.expect.seqs, `plan after ${check.afterSeq}: seqs`);
    }
    if (check.expect.firstSeq !== undefined) {
      assert(plan.action === 'compact', 'firstSeq only applies to compact');
      eq(plan.firstSeq, check.expect.firstSeq, `plan after ${check.afterSeq}: firstSeq`);
    }
    if (check.expect.lastSeq !== undefined) {
      assert(plan.action === 'compact', 'lastSeq only applies to compact');
      eq(plan.lastSeq, check.expect.lastSeq, `plan after ${check.afterSeq}: lastSeq`);
    }
    if (typeof check.expect.messageCount === 'number') {
      assert(plan.action === 'compact', 'messageCount only applies to compact');
      eq(plan.messages.length, check.expect.messageCount, 'messages in span');
    }
  }
  for (let cut = 1; cut <= events.length; cut++) {
    const prefix = events.slice(0, cut);
    const prefixValid = await engine.sessionValidate(prefix);
    assert(prefixValid.ok, `prefix ${cut} validates: ${JSON.stringify(prefixValid)}`);
    const repair = await engine.sessionRepair(prefix, 1_766_000_999_000);
    assert(repair.ok, `prefix ${cut} repairs: ${JSON.stringify(repair)}`);
    const repaired = [...prefix, ...repair.append];
    const after = await engine.sessionValidate(repaired);
    assert(after.ok, `repaired prefix ${cut} validates: ${JSON.stringify(after)}`);
    const d = await engine.sessionDerive(repaired);
    assert(d.ok, `repaired prefix ${cut} derives`);
    eq([d.open.turn, d.open.step, d.open.compaction ?? false], [false, false, false], `prefix ${cut} closed`);
    eq(d.orphans, [], `prefix ${cut} has no orphans`);
    eq(d.pendingApprovals, [], `prefix ${cut} has no pending approvals`);
  }
  await replayWorkspace(recording, engine);
}

async function main() {
  const engine = new WasmTools();
  const results: { name: string; ok: boolean; error?: string }[] = [];
  try {
    await initStudioCore();
    try {
      const patch = JSON.stringify({
        files: { 'src/a.ts': 'const answer = 42;\n' },
        patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const answer = 42;\n+const answer = 43;\n',
      });
      eq(JSON.parse(patch_validate(patch)).ok, true, 'patch validate export');
      const applied = JSON.parse(patch_apply(patch));
      eq(applied.files['src/a.ts'], 'const answer = 43;\n', 'patch apply export');
      eq(JSON.parse(search_index_reset()).ok, true, 'search reset export');
      eq(JSON.parse(search_index_replace_files(JSON.stringify({ files: { 'src/a.ts': 'const answer = 43;\n' }, revision: 1 }))).ok, true, 'search snapshot export');
      const found = JSON.parse(search_index_search(JSON.stringify({ pattern: 'answer', literal: true })));
      eq(found.matches.map((m: { path: string; line: number; column: number }) => [m.path, m.line, m.column]), [['src/a.ts', 1, 7]], 'search query export');
      results.push({ name: 'wasm-patch-and-search', ok: true });
    } catch (error) {
      results.push({ name: 'wasm-patch-and-search', ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    for (const recording of recordings) {
      try {
        await checkRecording(recording, engine);
        results.push({ name: recording.name, ok: true });
      } catch (error) {
        results.push({ name: recording.name, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
  } finally {
    engine.dispose();
  }
  const names = recordings.map((recording) => recording.name);
  for (const required of ['compaction', 'two-file-patch']) {
    assert(names.includes(required), `required recording ${required} is missing`);
  }
  const failed = results.filter((result) => !result.ok);
  return { passed: failed.length === 0, total: results.length, failed, results };
}

main().then(
  (result) => {
    document.getElementById('result')!.textContent = JSON.stringify(result, null, 2);
    document.title = result.passed ? `REPLAY PASS ${result.total}` : `REPLAY FAIL ${result.failed.length}/${result.total}`;
  },
  (error) => {
    document.getElementById('result')!.textContent = 'EXCEPTION: ' + (error instanceof Error ? error.stack ?? error.message : String(error));
    document.title = 'REPLAY EXCEPTION';
  },
);
