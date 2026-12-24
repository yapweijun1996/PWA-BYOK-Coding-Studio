import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import { t } from '../i18n';
import type { Edit } from '../tools/agent-adapter';
import { removedText } from '../tools/diff-view';
import { MUTATING } from '../tools/dispatcher';
import { sha256Hex } from '../vfs/hash';
import type { Change } from '../vfs/workspace';

/** What a tool answered, or an empty object when that is not JSON: not every tool answers with JSON. */
export function resultData(message: ToolResultMessage): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join(''));
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** What each approved write reported, with the edits logged beside it. */
function writes(messages: readonly AgentMessage[]): { changes: Change[]; edits: Edit[] }[] {
  return messages.flatMap((message) => {
    if (message.role !== 'toolResult' || message.isError || !MUTATING.has(message.toolName)) return [];
    const { changes } = resultData(message);
    return [{ changes: Array.isArray(changes) ? changes as Change[] : [], edits: (message.details as { lines?: Edit[] } | undefined)?.lines ?? [] }];
  });
}

/**
 * `path` is where the turn left the file, or where it was when it is deleted. `line` is where its last edit starts, in sessions
 * that recorded it. `before` has the content hash each path had before the turn, null for no file.
 */
export type ChangedFile = { path: string; line?: number; before: { path: string; hash: string | null }[] }
  & ({ kind: 'created' | 'edited' | 'deleted' } | { kind: 'moved'; from: string });

/**
 * The files a turn left different, from what the workspace reported after each approved write and not from what was proposed.
 * `messages` must be the turn as logged: compaction removes results from the model's history.
 */
export function changedFiles(messages: readonly AgentMessage[]): ChangedFile[] {
  const net = new Map<string, Change>();
  const lines = new Map<string, number>();
  for (const { changes, edits } of writes(messages)) {
    for (const { path, line } of edits) lines.set(path, line);
    for (const { path, before, after } of changes) {
      net.set(path, { path, before: net.has(path) ? net.get(path)!.before : before, after });
      if (before === null || after === null) lines.delete(path); // a line of content that is gone
    }
  }
  const files = [...net.values()].filter(({ before, after }) => before !== after);
  const created = files.filter(({ before }) => before === null);
  const changed: ChangedFile[] = [];
  for (const { path, before, after } of files) {
    if (before === null) continue;
    // The same content under a new path is a move.
    const target = after === null ? created.findIndex((file) => file.after === before) : -1;
    if (target >= 0) {
      const to = created.splice(target, 1)[0]!.path;
      changed.push({ kind: 'moved', from: path, path: to, before: [{ path, hash: before }, { path: to, hash: null }] });
    } else if (after === null) changed.push({ kind: 'deleted', path, before: [{ path, hash: before }] });
    else changed.push({ kind: 'edited', path, line: lines.get(path), before: [{ path, hash: before }] });
  }
  return [...changed, ...created.map(({ path }) => ({ kind: 'created' as const, path, before: [{ path, hash: null }] }))];
}

/** Whether the workspace is back to what it had before the change, whoever did that: Undo, a checkpoint or the user. */
export const isUndone = (file: ChangedFile, hashOf: (path: string) => string | null) => file.before.every(({ path, hash }) => hashOf(path) === hash);

/**
 * The diffs of a file the turn edited, oldest first, or the one that shows what it deleted. Empty when the file was created or
 * moved, or when no diff was logged.
 */
export function editDiffs(messages: readonly AgentMessage[], { kind, path }: ChangedFile): string[] {
  if (kind !== 'edited' && kind !== 'deleted') return [];
  let diffs: string[] = [];
  for (const { changes, edits } of writes(messages)) {
    const change = changes.find((item) => item.path === path);
    if (!change) continue;
    const logged = edits.flatMap((edit) => edit.path === path && edit.diff ? [edit.diff] : []);
    // Edits from before a deletion, a move or a new file say nothing about what is there now.
    diffs = change.before === null || change.after === null ? logged : [...diffs, ...logged];
  }
  return diffs;
}

/** What a deleted file contained, or undefined when the log does not have it exactly: secrets are removed there. */
export async function deletedBytes(messages: readonly AgentMessage[], file: ChangedFile): Promise<Uint8Array | undefined> {
  const [diff] = file.kind === 'deleted' ? editDiffs(messages, file) : [];
  if (!diff) return undefined;
  // Not `file.before`: the turn can have edited the file before it deleted it.
  const deletion = writes(messages).flatMap(({ changes }) => changes).filter(({ path, after }) => path === file.path && after === null).at(-1);
  const bytes = new TextEncoder().encode(removedText(diff));
  return await sha256Hex(bytes) === deletion?.before ? bytes : undefined;
}

/** One line about a file, with its paths written by `show`. */
export function changeText(file: ChangedFile, show: (path: string) => string): string {
  switch (file.kind) {
    case 'created': return t('changes.created', { path: show(file.path) });
    case 'edited': return t('changes.edited', { path: show(file.path) });
    case 'deleted': return t('changes.deleted', { path: show(file.path) });
    case 'moved': return t('changes.moved', { from: show(file.from), to: show(file.path) });
  }
}
