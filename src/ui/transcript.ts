// A session as one Markdown file for people: requests, answers, questions, plans and changed files. Session history and Export log have the rest.
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { intlLocale, t } from '../i18n';
import type { LogEvent, TurnEndReason } from '../session/types';
import { MUTATING } from '../tools/dispatcher';
import type { Change } from '../vfs/workspace';
import { outputItems, resultData, userText, type OutputItem } from './agent-output';
import { closeFence } from './markdown';

type Exchange = { request: string; messages: AgentMessage[]; end?: TurnEndReason };

const quote = (text: string) => text.trim().split('\n').map((line) => `> ${line}`.trimEnd()).join('\n');

/** Reads the log and not the model's history, because compaction replaces the older messages there. */
function exchanges(events: readonly LogEvent[]): Exchange[] {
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

function itemMarkdown(item: OutputItem): string[] {
  switch (item.kind) {
    case 'text': return [closeFence(item.text.trim())];
    case 'question': return [quote(`${item.question}\n\n${item.answer === undefined ? t('step.skipped') : t('step.answer', { answer: item.answer })}`)];
    case 'step': return item.plan === undefined ? [] : [closeFence(item.plan.trim()), ...(item.decision ? [quote(item.decision)] : [])];
    case 'notice': return [];
  }
}

const code = (path: string) => path.includes('`') ? `\`\` ${path} \`\`` : `\`${path}\``;

/** The files a turn left different, from what the workspace reported after each approved write and not from what was proposed. */
function changedFiles(messages: readonly AgentMessage[]): string[] {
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
    if (target >= 0) lines.push(t('transcript.moved', { from: code(path), to: code(created.splice(target, 1)[0]!.path) }));
    else lines.push(t(after === null ? 'transcript.deleted' : 'transcript.edited', { path: code(path) }));
  }
  lines.push(...created.map(({ path }) => t('transcript.created', { path: code(path) })));
  return lines.length ? [`**${t('transcript.files')}**`, lines.map((line) => `- ${line}`).join('\n')] : [];
}

export function transcriptMarkdown(events: readonly LogEvent[]): string {
  const started = new Date(events[0]?.time ?? 0).toLocaleString(intlLocale, { dateStyle: 'medium', timeStyle: 'short' });
  const parts = exchanges(events).map(({ request, messages, end }) => {
    const answer = outputItems(messages, () => '').flatMap(itemMarkdown);
    if (end === 'aborted') answer.push(`*${t('status.stopped')}*`);
    else if (end === 'interrupted') answer.push(`*${t('agent.interrupted')}*`);
    else if (end === 'error') answer.push(`*${t('status.agentFailed')}*`);
    return [`**${t('transcript.user')}**`, quote(request), `**${t('transcript.agent')}**`, ...answer, ...changedFiles(messages)].join('\n\n');
  });
  return `${[`# ${t('transcript.title')}\n\n${started}`, ...parts].join('\n\n---\n\n')}\n`;
}
