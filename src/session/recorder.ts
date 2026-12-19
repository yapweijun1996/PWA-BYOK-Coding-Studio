// Serialized, redacting writer for one session's event log.
import { SessionLogError, type SessionDb } from './db';
import type { LogEvent, NewEvent } from './types';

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
    let json = JSON.stringify(event);
    for (const secret of this.opts.secrets()) {
      if (!secret) continue;
      for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1)])) json = json.split(form).join('[redacted]');
    }
    return JSON.parse(json) as LogEvent;
  }
}
