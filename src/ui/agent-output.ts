// What a run looks like to the user: the answers, the questions the user was asked, and one short line per tool step.
// A tool result is data for the model and is never shown here; Session history keeps it in full.
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { t } from '../i18n';
import { updateMarkdown } from './markdown';

export type OutputItem =
  /** The model's own words, laid out as Markdown. */
  | { kind: 'text'; text: string }
  /** The app's words, such as a provider error, shown exactly as they are. */
  | { kind: 'notice'; text: string }
  /** Without an answer the user skipped the question. */
  | { kind: 'question'; question: string; answer?: string }
  | { kind: 'step'; text: string; problem?: string };

/** Tool arguments come from the model, so any field may be missing or have another type. */
function stepText(name: string, args: Record<string, unknown>): string {
  const arg = (key: string) => typeof args[key] === 'string' ? args[key] : '';
  switch (name) {
    case 'read_dir': return t('step.readDir', { path: arg('path') || '/' });
    case 'read_file': return t('step.readFile', { path: arg('path') });
    case 'read_spill': return t('step.readSpill');
    case 'search_text': return t('step.search', { pattern: arg('pattern') });
    case 'write_file': return t('step.write', { path: arg('path') });
    case 'delete_file': return t('step.delete', { path: arg('path') });
    case 'move_file': return t('step.move', { from: arg('from'), to: arg('to') });
    case 'propose_patch': return t('step.patch', { count: Array.isArray(args.operations) ? args.operations.length : 0 });
    case 'todo_write': return t('step.todo');
    case 'exit_plan_mode': return t('step.plan');
    case 'ask_user_question': return t('step.ask');
    default: return name;
  }
}

function parse(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
  } catch {
    return {}; // not every tool answers with JSON
  }
}

/** `problemOf` turns a tool's error code, if it gave one, into a few words for the user. */
export function outputItems(messages: readonly AgentMessage[], problemOf: (code?: string) => string): OutputItem[] {
  const items: OutputItem[] = [];
  const calls = new Map<string, Record<string, unknown>>();
  for (const message of messages) {
    if (message.role === 'assistant' && message.stopReason !== 'error') {
      for (const part of message.content) {
        if (part.type === 'text' && part.text.trim()) items.push({ kind: 'text', text: part.text });
        // A call is shown once it has a result: while it streams, its arguments are incomplete.
        else if (part.type === 'toolCall') calls.set(part.id, part.arguments);
      }
    } else if (message.role === 'toolResult') {
      const args = calls.get(message.toolCallId) ?? {};
      const output = parse(message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join(''));
      if (message.isError) {
        items.push({ kind: 'step', text: stepText(message.toolName, args), problem: problemOf(typeof output.code === 'string' ? output.code : undefined) });
      } else if (message.toolName === 'ask_user_question' && typeof args.question === 'string') {
        items.push({ kind: 'question', question: args.question, ...(typeof output.answer === 'string' ? { answer: output.answer } : {}) });
      } else {
        items.push({ kind: 'step', text: stepText(message.toolName, args) });
      }
    }
  }
  return items;
}

const line = (className: string, text: string) => {
  const p = document.createElement('p');
  p.className = className;
  p.textContent = text;
  return p;
};

function renderItem(item: OutputItem): HTMLElement {
  switch (item.kind) {
    case 'text': {
      const answer = document.createElement('div');
      updateMarkdown(answer, item.text);
      return answer;
    }
    case 'notice': return line('agent-plain', item.text);
    case 'step': {
      const step = line('agent-step', item.problem ? `${item.text} · ${item.problem}` : item.text);
      step.dataset.state = item.problem ? 'failed' : 'done';
      return step;
    }
    case 'question': {
      const block = document.createElement('div');
      block.className = 'agent-question';
      block.append(
        line('question', item.question),
        line('answer', item.answer === undefined ? t('step.skipped') : t('step.answer', { answer: item.answer })),
      );
      return block;
    }
  }
}

/** What each box shows now, one entry per child. Nothing else may change the content of a box. */
const shown = new WeakMap<HTMLElement, OutputItem[]>();

/**
 * Called for every streamed piece of an answer, so items that did not change keep their nodes, and with them the selection and
 * scroll position. Keys are removed before anything is laid out: afterwards one could be split over several nodes.
 */
export function renderOutput(target: HTMLElement, items: readonly OutputItem[], redact: (text: string) => string): void {
  const safe = items.map((item) => Object.fromEntries(
    Object.entries(item).map(([key, value]) => [key, key === 'kind' ? value : redact(value)]),
  ) as unknown as OutputItem);
  const before = shown.get(target) ?? [];
  let same = 0;
  while (same < safe.length && JSON.stringify(safe[same]) === JSON.stringify(before[same])) same++;
  // The answer that is still being written is extended in place.
  const [old, item] = [before[same], safe[same]];
  if (old?.kind === 'text' && item?.kind === 'text') updateMarkdown(target.children[same++] as HTMLElement, item.text);
  for (const stale of [...target.children].slice(same)) stale.remove();
  target.append(...safe.slice(same).map(renderItem));
  shown.set(target, safe);
}

/** The answer in `target` as Markdown: the model's own words, without steps, questions and notices. Keys are already removed. */
export function answerText(target: HTMLElement): string {
  return (shown.get(target) ?? []).flatMap((item) => item.kind === 'text' ? [item.text.trim()] : []).join('\n\n');
}
