import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import { t } from '../i18n';
import type { Edit } from '../tools/agent-adapter';
import { MUTATING } from '../tools/dispatcher';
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

const loggedEdits = (message: ToolResultMessage) => (message.details as { lines?: Edit[] } | undefined)?.lines ?? [];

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
  for (const message of messages) {
    if (message.role !== 'toolResult' || message.isError || !MUTATING.has(message.toolName)) continue;
    const { changes } = resultData(message);
    for (const { path, before, after } of Array.isArray(changes) ? changes as Change[] : []) {
      net.set(path, { path, before: net.has(path) ? net.get(path)!.before : before, after });
    }
    for (const { path, line } of loggedEdits(message)) lines.set(path, line);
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

/** The diffs of a file the turn edited, oldest first. Empty when it was created or moved, or when no diff was logged. */
export function editDiffs(messages: readonly AgentMessage[], path: string): string[] {
  if (changedFiles(messages).find((file) => file.path === path)?.kind !== 'edited') return [];
  return messages.flatMap((message) => message.role === 'toolResult' && !message.isError
    ? loggedEdits(message).flatMap((edit) => edit.path === path && edit.diff ? [edit.diff] : []) : []);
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
