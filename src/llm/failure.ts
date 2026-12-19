// One place that turns a failed model request into a failure code. Everything else routes on the code, never on provider text.
// The text patterns come from pi-ai (isContextOverflow, isRetryableAssistantError), which tracks the providers' wording.
import { isContextOverflow, isRetryableAssistantError, type AssistantMessage } from '@earendil-works/pi-ai';

export type FailureCode =
  | 'CONTEXT_WINDOW_EXCEEDED' | 'RATE_LIMITED' | 'SERVER_ERROR' | 'AUTH' | 'QUOTA'
  | 'NETWORK' | 'TIMEOUT' | 'EMPTY_RESPONSE' | 'ABORTED' | 'BAD_REQUEST' | 'UNKNOWN';

export interface LlmFailure {
  code: FailureCode;
  message: string;
  status?: number;
  /** What the provider asked us to wait before the next attempt. */
  retryAfterMs?: number;
}

/** The HTTP answer of the latest request, captured by the `onResponse` stream option. */
export interface ResponseInfo {
  status: number;
  headers: Record<string, string>;
}

export interface ClassifyContext {
  contextWindow?: number;
  response?: ResponseInfo;
  /** The idle watchdog aborted the request. */
  idleTimeout?: boolean;
  /** The user pressed Stop. */
  userStopped?: boolean;
}

/** `retry-after-ms`, or `retry-after` as seconds or an HTTP date. */
export function retryAfterMs(headers: Record<string, string> | undefined, now = Date.now()): number | undefined {
  if (!headers) return undefined;
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const ms = Number.parseFloat(lower['retry-after-ms'] ?? '');
  if (Number.isFinite(ms) && ms >= 0) return Math.round(ms);
  const raw = lower['retry-after'];
  if (!raw) return undefined;
  const seconds = Number.parseFloat(raw);
  const delay = Number.isNaN(seconds) ? Date.parse(raw) - now : seconds * 1000;
  return Number.isFinite(delay) && delay >= 0 ? Math.round(delay) : undefined;
}

const NETWORK_TEXT = /failed to fetch|fetch failed|network ?error|load failed|econn|enotfound|socket|connection (?:error|refused|reset)/i;

const hasAnswer = (message: AssistantMessage) =>
  message.content.some((part) => (part.type === 'text' && part.text.trim() !== '') || part.type === 'toolCall');

/** Returns undefined when the message is a normal answer. */
export function classifyFailure(message: AssistantMessage, ctx: ClassifyContext = {}): LlmFailure | undefined {
  const status = ctx.response?.status;
  const retryAfter = retryAfterMs(ctx.response?.headers);
  const base = { message: message.errorMessage ?? '', ...(status ? { status } : {}), ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}) };
  if (message.stopReason === 'aborted') {
    // A watchdog abort looks like a user abort to the library; the host knows which one it was.
    return ctx.idleTimeout && !ctx.userStopped
      ? { code: 'TIMEOUT', message: 'The model stopped responding' }
      : { code: 'ABORTED', message: 'Stopped' };
  }
  if (message.stopReason === 'error') {
    if (isContextOverflow(message, ctx.contextWindow)) return { code: 'CONTEXT_WINDOW_EXCEEDED', ...base };
    if (status === 401 || status === 403) return { code: 'AUTH', ...base };
    if (status === 429) return { code: isRetryableAssistantError(message) || !message.errorMessage ? 'RATE_LIMITED' : 'QUOTA', ...base };
    if (status !== undefined && (status === 408 || status === 409 || status >= 500)) return { code: 'SERVER_ERROR', ...base };
    if (status !== undefined && status >= 400) return { code: 'BAD_REQUEST', ...base };
    if (NETWORK_TEXT.test(message.errorMessage ?? '')) return { code: 'NETWORK', ...base };
    return { code: isRetryableAssistantError(message) ? 'SERVER_ERROR' : 'UNKNOWN', ...base };
  }
  if (message.stopReason === 'stop' && !hasAnswer(message)) return { code: 'EMPTY_RESPONSE', message: 'The model returned an empty answer' };
  return undefined;
}
