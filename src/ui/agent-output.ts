// What a run looks like to the user: the answers, the questions the user was asked, and one short line per tool step.
// A tool result is data for the model and is never shown here; Session history keeps it in full.
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { t } from '../i18n';

export type OutputItem =
  | { kind: 'text'; text: string }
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

export function renderOutput(target: HTMLElement, items: readonly OutputItem[], redact: (text: string) => string): void {
  const line = (className: string, text: string) => {
    const p = document.createElement('p');
    p.className = className;
    p.textContent = redact(text);
    return p;
  };
  target.replaceChildren(...items.map((item) => {
    if (item.kind === 'text') return line('agent-text', item.text);
    if (item.kind === 'step') {
      const step = line('agent-step', item.problem ? `${item.text} · ${item.problem}` : item.text);
      step.dataset.state = item.problem ? 'failed' : 'done';
      return step;
    }
    const block = document.createElement('div');
    block.className = 'agent-question';
    block.append(
      line('question', item.question),
      line('answer', item.answer === undefined ? t('step.skipped') : t('step.answer', { answer: item.answer })),
    );
    return block;
  }));
}
