// Serialized, redacting writer for one session's event log.
import { SessionLogError, type SessionDb } from './db';
import type { LogEvent, NewEvent } from './types';

export function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') {
    let out = value;
    for (const secret of secrets) out = out.split(secret).join('[redacted]');
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, item] of Object.entries(value)) out[key] = redactValue(item, secrets);
    return out;
  }
  return value;
}

/** Anything shorter is not a key but one that is still being typed, and would be found in ordinary words of the log. */
const MIN_KEY_LENGTH = 8;

/** Removes keys that were saved after `data` was logged. The log itself stays as it was written. */
export function redactLogged(data: unknown, secrets: readonly string[]): unknown {
  const keys = secrets.filter(({ length }) => length >= MIN_KEY_LENGTH);
  return keys.length ? redactValue(data, keys) : data;
}

export interface RecorderOptions {
  db: Pick<SessionDb, 'append'>;
  sessionId: string;
  nextSeq: number;
  /** Secrets (API keys) to remove from every event. Read on each record(). */
  secrets: () => string[];
  now?: () => number;
}

export class SessionRecorder {
  private seq: number;
  private tail: Promise<void> = Promise.resolve();
  failure: SessionLogError | undefined;
  private readonly opts: RecorderOptions;

  constructor(opts: RecorderOptions) {
    this.opts = opts;
    this.seq = opts.nextSeq;
  }

  get nextSeq(): number {
    return this.seq;
  }

  /** seq and time are assigned now, so the log order is the call order. The promise resolves when the event is durable. */
  record(event: NewEvent): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    const full = this.redact({ seq: this.seq++, time: (this.opts.now ?? Date.now)(), ...event } as LogEvent);
    const write = this.tail.then(async () => {
      if (this.failure) throw this.failure;
      try {
        await this.opts.db.append(this.opts.sessionId, full);
      } catch (e) {
        this.failure = e instanceof SessionLogError ? e : new SessionLogError('IO', String((e as Error)?.message ?? e));
        throw this.failure;
      }
    });
    this.tail = write.catch(() => {});
    return write;
  }

  /** Resolves when everything queued so far is durable; rejects if the log has failed. */
  async flush(): Promise<void> {
    await this.tail;
    if (this.failure) throw this.failure;
  }

  private redact(event: LogEvent): LogEvent {
    const secrets = [...new Set(this.opts.secrets().filter(Boolean))].sort((a, b) => b.length - a.length);
    if (secrets.length === 0) return event;
    return { ...event, data: redactValue(event.data, secrets) } as LogEvent;
  }
}
