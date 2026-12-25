// A session as one Markdown file for people: requests, answers, questions, plans and changed files. Session history and Export log have the rest.
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { intlLocale, t } from '../i18n';
import type { LogEvent, TurnEndReason } from '../session/types';
import { outputItems, userText, type OutputItem } from './agent-output';
import { changedFiles, changeText } from './changed-files';
import { closeFence, plainText } from './markdown';

export type Exchange = { request: string; messages: AgentMessage[]; end?: TurnEndReason };

const quote = (text: string) => text.trim().split('\n').map((line) => `> ${line}`.trimEnd()).join('\n');

/** Reads the log and not the model's history, because compaction replaces the older messages there. */
export function exchanges(events: readonly LogEvent[]): Exchange[] {
  const all: Exchange[] = [];
  for (const event of events) {
    const current = all.at(-1);
    if (event.type === 'user/message') all.push({ request: userText(event.data.message as unknown as AgentMessage), messages: [] });
    else if (event.type === 'assistant/message' || event.type === 'tool/result') current?.messages.push(event.data.message as unknown as AgentMessage);
    // The user saw the beginning of an answer they stopped. A failed attempt was replaced by the retry.
    else if (event.type === 'assistant/attempt' && event.data.message.stopReason === 'aborted') current?.messages.push(event.data.message as unknown as AgentMessage);
    // A retry ends the turn and starts another one for the same request, so the last end counts.
    else if (event.type === 'turn/end' && current) current.end = event.data.reason;
  }
  return all;
}

/** How a turn ended, when that was not with an answer. */
export function endText(end?: TurnEndReason): string | undefined {
  if (end === 'aborted') return t('status.stopped');
  if (end === 'interrupted') return t('agent.interrupted');
  if (end === 'error') return t('status.agentFailed');
  return undefined;
}

function itemMarkdown(item: OutputItem): string[] {
  switch (item.kind) {
    case 'text': return [closeFence(item.text.trim())];
    case 'question': return [quote(`${item.question}\n\n${item.answer === undefined ? t('step.skipped') : t('step.answer', { answer: item.answer })}`)];
    case 'step': return item.plan === undefined ? [] : [closeFence(item.plan.trim()), ...(item.decision ? [quote(item.decision)] : [])];
    case 'notice':
    case 'changes': return []; // written once per turn, below
  }
}

const code = (path: string) => path.includes('`') ? `\`\` ${path} \`\`` : `\`${path}\``;

/** What a search finds in a conversation: the requests, answers, questions, plans and changed files, as they are read on screen. */
export function searchText(events: readonly LogEvent[], redact: (text: string) => string): string {
  const read = (markdown: string) => plainText(redact(markdown)); // in this order: the layout could take signs out of a key
  return exchanges(events).flatMap(({ request, messages }) => [
    redact(request),
    ...outputItems(messages, () => '').flatMap((item) => item.kind === 'text' ? [read(item.text)]
      : item.kind === 'question' ? [redact(item.question), redact(item.answer ?? '')]
      : item.kind === 'step' && item.plan ? [read(item.plan), redact(item.decision ?? '')] : []),
    ...changedFiles(messages).map(({ path }) => redact(path)),
  ]).join('\n');
}

export function transcriptMarkdown(events: readonly LogEvent[]): string {
  const started = new Date(events[0]?.time ?? 0).toLocaleString(intlLocale, { dateStyle: 'medium', timeStyle: 'short' });
  const parts = exchanges(events).map(({ request, messages, end }) => {
    const answer = outputItems(messages, () => '').flatMap(itemMarkdown);
    const ending = endText(end);
    if (ending) answer.push(`*${ending}*`);
    const files = changedFiles(messages);
    if (files.length) answer.push(`**${t('changes.heading')}**`, files.map((file) => `- ${changeText(file, code)}`).join('\n'));
    return [`**${t('transcript.user')}**`, quote(request), `**${t('transcript.agent')}**`, ...answer].join('\n\n');
  });
  return `${[`# ${t('transcript.title')}\n\n${started}`, ...parts].join('\n\n---\n\n')}\n`;
}
