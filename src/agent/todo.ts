// The model's task list. One write replaces the whole list; the newest `todo/write` event in the session log is the current list.
import type { LogEvent } from '../session/types';

export type TodoStatus = 'pending' | 'in_progress' | 'completed';
export interface TodoItem {
  content: string;
  status: TodoStatus;
}

export const TODO_LIMITS = { items: 20, contentChars: 200 };
const STATUSES: readonly string[] = ['pending', 'in_progress', 'completed'];

/** Strict: returns the cleaned list or an error message for the model. */
export function parseTodos(raw: unknown): { ok: true; items: TodoItem[] } | { ok: false; message: string } {
  const items = (raw as { items?: unknown } | null)?.items;
  if (!Array.isArray(items) || items.length > TODO_LIMITS.items) return { ok: false, message: `items must be a list of at most ${TODO_LIMITS.items}` };
  const clean: TodoItem[] = [];
  for (const item of items) {
    const { content, status } = (item ?? {}) as { content?: unknown; status?: unknown };
    if (typeof content !== 'string' || !content.trim() || content.length > TODO_LIMITS.contentChars) {
      return { ok: false, message: `each item needs content of 1 to ${TODO_LIMITS.contentChars} characters` };
    }
    if (typeof status !== 'string' || !STATUSES.includes(status)) return { ok: false, message: 'status must be pending, in_progress or completed' };
    clean.push({ content: content.trim(), status: status as TodoStatus });
  }
  if (clean.filter((i) => i.status === 'in_progress').length > 1) return { ok: false, message: 'at most one item may be in_progress' };
  return { ok: true, items: clean };
}

export function latestTodos(events: readonly LogEvent[]): TodoItem[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === 'todo/write') return event.data.items as TodoItem[];
  }
  return [];
}
