import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import { t } from '../i18n';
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

/** `path` is where the file is now, or where it was when it is deleted. */
export type ChangedFile = { kind: 'created' | 'edited' | 'deleted'; path: string } | { kind: 'moved'; from: string; path: string };

/**
 * The files a turn left different, from what the workspace reported after each approved write and not from what was proposed.
 * `messages` must be the turn as logged: compaction removes results from the model's history.
 */
export function changedFiles(messages: readonly AgentMessage[]): ChangedFile[] {
  const net = new Map<string, Change>();
  for (const message of messages) {
    if (message.role !== 'toolResult' || message.isError || !MUTATING.has(message.toolName)) continue;
    const { changes } = resultData(message);
    for (const { path, before, after } of Array.isArray(changes) ? changes as Change[] : []) {
      net.set(path, { path, before: net.has(path) ? net.get(path)!.before : before, after });
    }
  }
  const files = [...net.values()].filter(({ before, after }) => before !== after);
  const created = files.filter(({ before }) => before === null);
  const changed: ChangedFile[] = [];
  for (const { path, before, after } of files) {
    if (before === null) continue;
    // The same content under a new path is a move.
    const target = after === null ? created.findIndex((file) => file.after === before) : -1;
    if (target >= 0) changed.push({ kind: 'moved', from: path, path: created.splice(target, 1)[0]!.path });
    else changed.push({ kind: after === null ? 'deleted' : 'edited', path });
  }
  return [...changed, ...created.map(({ path }) => ({ kind: 'created' as const, path }))];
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
