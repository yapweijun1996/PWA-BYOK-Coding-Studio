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

/**
 * One line per file a turn left different, from what the workspace reported after each approved write and not from what was
 * proposed. `messages` must be the turn as logged: compaction removes results from the model's history.
 */
export function changedFiles(messages: readonly AgentMessage[], show: (path: string) => string = (path) => path): string[] {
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
  const lines: string[] = [];
  for (const { path, before, after } of files) {
    if (before === null) continue;
    // The same content under a new path is a move.
    const target = after === null ? created.findIndex((file) => file.after === before) : -1;
    if (target >= 0) lines.push(t('changes.moved', { from: show(path), to: show(created.splice(target, 1)[0]!.path) }));
    else lines.push(t(after === null ? 'changes.deleted' : 'changes.edited', { path: show(path) }));
  }
  return [...lines, ...created.map(({ path }) => t('changes.created', { path: show(path) }))];
}
