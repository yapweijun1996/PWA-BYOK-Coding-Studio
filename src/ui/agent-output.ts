// What a run looks like to the user: the answers, the questions the user was asked, and one short line per tool step.
// A tool result is data for the model and is never shown here; Session history keeps it in full.
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { PlanDecision } from '../agent/agent-tools';
import { t } from '../i18n';
import { changedFiles, changeText, editDiffs, isUndone, noContentText, resultData, type ChangedFile } from './changed-files';
import { updateMarkdown } from './markdown';

export type OutputItem =
  /** The model's own words, laid out as Markdown. */
  | { kind: 'text'; text: string }
  /** The app's words, such as a provider error, shown exactly as they are. */
  | { kind: 'notice'; text: string }
  /** Without an answer the user skipped the question. */
  | { kind: 'question'; question: string; answer?: string }
  /** `plan` and `decision` are for the transcript: the screen shows a plan only while it is reviewed. */
  | { kind: 'step'; text: string; problem?: string; plan?: string; decision?: string }
  /** The files the turn changed. */
  | { kind: 'changes'; files: ShownFile[] };
/** `mark` says that the file is back to what it was before the turn, `note` why there is no diff of an edited or deleted file. */
type ShownFile = ChangedFile & { opens: boolean; mark?: string; note?: string };

export function userText(message: AgentMessage): string {
  if (message.role !== 'user') return '';
  return typeof message.content === 'string' ? message.content
    : message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
}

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

function planOf(details: unknown, args: Record<string, unknown>): { plan?: string; decision?: string } {
  if (typeof args.plan !== 'string' || !args.plan.trim()) return {};
  const { decision, feedback } = (details ?? {}) as { decision?: PlanDecision; feedback?: string };
  if (decision === 'approved') return { plan: args.plan, decision: t('plan.approved') };
  if (decision === 'dismissed') return { plan: args.plan, decision: t('plan.dismissed') };
  if (decision === 'revise') return { plan: args.plan, decision: t('plan.revise', { feedback: feedback ?? '' }) };
  return { plan: args.plan }; // stopped during the review, or logged before decisions were kept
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
      const output = resultData(message);
      const plan = message.toolName === 'exit_plan_mode' ? planOf(message.details, args) : {};
      if (message.isError) {
        items.push({ kind: 'step', text: stepText(message.toolName, args), ...plan, problem: problemOf(typeof output.code === 'string' ? output.code : undefined) });
      } else if (message.toolName === 'ask_user_question' && typeof args.question === 'string') {
        items.push({ kind: 'question', question: args.question, ...(typeof output.answer === 'string' ? { answer: output.answer } : {}) });
      } else {
        items.push({ kind: 'step', text: stepText(message.toolName, args), ...plan });
      }
    }
  }
  return items;
}

const NOW = { created: 'changes.now.created', edited: 'changes.now.edited', deleted: 'changes.now.deleted', moved: 'changes.now.moved' } as const;

/**
 * The list below an answer; nothing when no file changed. `hashOf` reads the workspace as it is now, null for no file. In an
 * `earlier` turn a later one can have changed the file back, so the mark says how the file is now and not that it was undone.
 */
export function changesItem(messages: readonly AgentMessage[], hashOf?: (path: string) => string | null, earlier = false): OutputItem[] {
  const files = changedFiles(messages).map((file) => {
    const undone = !!hashOf && isUndone(file, hashOf);
    const gone = file.kind === 'deleted';
    const noDiff = (gone || file.kind === 'edited') && !undone && !editDiffs(messages, file).length;
    const opens = file.kind === 'edited' || (gone ? !noDiff : !undone);
    const mark = undone ? { mark: t(earlier ? NOW[file.kind] : 'changes.undone') } : {};
    return { ...file, opens, ...mark, ...(noDiff ? { note: gone ? noContentText(messages, file) : t('changes.noDiff') } : {}) };
  });
  return files.length ? [{ kind: 'changes', files }] : [];
}

const line = (className: string, text: string) => {
  const p = document.createElement('p');
  p.className = className;
  p.textContent = text;
  return p;
};

/** The path of a file with something to show is a button; the page opens `data-path` in the editor, at `data-line`. */
function changeEntry(file: ShownFile): HTMLElement {
  const entry = document.createElement('li');
  const mark = file.mark ? ` · ${file.mark}` : '';
  const note = document.createElement('small');
  note.textContent = file.note ?? '';
  if (!file.opens) {
    entry.append(changeText(file, (path) => path) + mark, ...(file.note ? [note] : []));
    return entry;
  }
  const open = document.createElement('button');
  open.type = 'button';
  open.dataset.path = open.textContent = file.path;
  if (file.line) open.dataset.line = String(file.line);
  // A path has no control characters, so NUL marks where the translated line has the button.
  const [before = '', after = ''] = changeText(file, (path) => path === file.path ? '\0' : path).split('\0');
  entry.append(before, open, after + mark, ...(file.note ? [note] : []));
  return entry;
}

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
    case 'changes': {
      const block = document.createElement('div');
      block.className = 'agent-changes';
      const list = document.createElement('ul');
      list.append(...item.files.map(changeEntry));
      block.append(line('', t('changes.heading')), list);
      return block;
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
  const safe = items.map((item) => JSON.parse(JSON.stringify(item), (key, value: unknown) => (
    typeof value === 'string' && key !== 'kind' ? redact(value) : value
  )) as OutputItem);
  const before = shown.get(target) ?? [];
  let same = 0;
  for (; same < safe.length; same++) {
    const [old, item] = [before[same], safe[same]!];
    if (JSON.stringify(old) === JSON.stringify(item)) continue;
    // The answer that is still being written is extended in place, and the files listed below it stay clickable.
    if (old?.kind !== 'text' || item.kind !== 'text') break;
    updateMarkdown(target.children[same] as HTMLElement, item.text);
  }
  for (const stale of [...target.children].slice(same)) stale.remove();
  target.append(...safe.slice(same).map(renderItem));
  shown.set(target, safe);
}

/** The answer in `target` as Markdown: the model's own words, without steps, questions and notices. Keys are already removed. */
export function answerText(target: HTMLElement): string {
  return (shown.get(target) ?? []).flatMap((item) => item.kind === 'text' ? [item.text.trim()] : []).join('\n\n');
}
