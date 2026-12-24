// Tools that talk to the user or keep notes rather than touch the workspace: todo_write, exit_plan_mode, ask_user_question.
// They never reach the dispatcher, so they cannot widen what a mode may do: Plan mode stays read-only for workspace files
// even after the user approves a plan.
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { arr, lit, obj, opt, str, union } from '@earendil-works/pi-schema';
import { t } from '../i18n';
import type { AgentMode } from '../session/types';
import { parseTodos, type TodoItem } from './todo';

export interface AskSpec {
  title: string;
  /** Markdown from the model. */
  body?: string;
  options?: string[];
  /** Label of a free text field; absent means no text field. */
  textLabel?: string;
  /** `needsText`: with an empty text field the button leads there instead of answering. */
  actions: { id: string; label: string; needsText?: boolean }[];
}
export interface AskAnswer {
  /** The id of the action chosen, or `option` when an option button was used. */
  action: string;
  option?: string;
  text: string;
}
export interface Interaction {
  /** Blocks until the user answers. Rejects when the signal aborts (Stop). */
  ask(spec: AskSpec, signal?: AbortSignal): Promise<AskAnswer>;
}

export type PlanDecision = 'approved' | 'revise' | 'dismissed';

export interface InteractiveToolOptions {
  mode: AgentMode;
  interaction: Interaction;
  onTodos(items: TodoItem[]): Promise<void>;
  onPlanDecision(decision: PlanDecision): void;
}

export const PLAN_LIMIT_CHARS = 20_000;
/** Models often offer more than the 2 to 4 asked for; a call above this limit is refused. */
export const MAX_OPTIONS = 8;

/** `details` are kept in the log and never sent to the model. */
const text = (value: unknown, details: { decision?: PlanDecision; feedback?: string } = {}) => ({ details, content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }] });
const failure = (code: string, message: string) => ({ isError: true, details: { code }, content: [{ type: 'text' as const, text: JSON.stringify({ code, message }) }] });

export function interactiveTools({ mode, interaction, onTodos, onPlanDecision }: InteractiveToolOptions): AgentTool[] {
  const tools: AgentTool[] = [];

  if (mode !== 'ask') {
    tools.push({
      name: 'todo_write', label: 'Task list', executionMode: 'sequential',
      description: 'Replace the whole task list. Send every item each time; at most one item is in_progress.',
      parameters: obj({ items: arr(obj({ content: str(), status: union([lit('pending'), lit('in_progress'), lit('completed')]) })) }),
      async execute(_id, args) {
        const parsed = parseTodos(args);
        if (!parsed.ok) return failure('INVALID_ARGS', parsed.message);
        await onTodos(parsed.items);
        return text({ ok: true, items: parsed.items.length });
      },
    });
  }

  if (mode === 'plan') {
    tools.push({
      name: 'exit_plan_mode', label: 'Submit plan', executionMode: 'sequential',
      description: 'Submit the finished plan as Markdown for the user to review, then stop. The user approves, asks for changes or dismisses it.',
      parameters: obj({ plan: str({ maxLength: PLAN_LIMIT_CHARS }) }),
      async execute(_id, args, signal) {
        const plan = (args as { plan?: unknown }).plan;
        if (typeof plan !== 'string' || !plan.trim()) return failure('INVALID_ARGS', 'plan must be non-empty text');
        const answer = await interaction.ask({
          title: t('ask.planTitle'), body: plan, textLabel: t('ask.feedbackLabel'),
          actions: [{ id: 'approve', label: t('ask.approve') }, { id: 'revise', label: t('ask.revise'), needsText: true }, { id: 'dismiss', label: t('ask.dismiss') }],
        }, signal);
        if (answer.action === 'approve') {
          onPlanDecision('approved');
          return text('The user approved the plan. Do not change any files in this mode. Stop now: the user will switch to Code mode to apply it.', { decision: 'approved' });
        }
        if (answer.action === 'revise' && answer.text.trim()) {
          onPlanDecision('revise');
          return text(`The user asked for changes: ${answer.text.trim()}\nRevise the plan and submit it again with exit_plan_mode.`, { decision: 'revise', feedback: answer.text.trim() });
        }
        onPlanDecision('dismissed');
        return text('The user dismissed the plan. Do not continue with it.', { decision: 'dismissed' });
      },
    });
  }

  tools.push({
    name: 'ask_user_question', label: 'Ask the user', executionMode: 'sequential',
    description: `Ask the user one question and wait for the answer. Offer 2 to 4 short options when the answers are known, never more than ${MAX_OPTIONS}.`,
    parameters: obj({ question: str({ maxLength: 500 }), options: opt(arr(str({ maxLength: 120 }), { maxItems: MAX_OPTIONS })) }),
    async execute(_id, args, signal) {
      const { question, options } = args as { question?: unknown; options?: unknown };
      if (typeof question !== 'string' || !question.trim()) return failure('INVALID_ARGS', 'question must be non-empty text');
      const list = Array.isArray(options) ? options.filter((o): o is string => typeof o === 'string' && o.trim() !== '').slice(0, MAX_OPTIONS) : [];
      const answer = await interaction.ask({
        title: question.trim(), options: list, textLabel: t('ask.answerLabel'),
        actions: [{ id: 'answer', label: t('ask.send') }, { id: 'skip', label: t('ask.skip') }],
      }, signal);
      if (answer.action === 'option' && answer.option) return text({ answer: answer.option });
      if (answer.action === 'answer' && answer.text.trim()) return text({ answer: answer.text.trim() });
      return text({ skipped: true, note: 'The user did not answer. Continue with your best judgement or stop.' });
    },
  });

  return tools;
}
