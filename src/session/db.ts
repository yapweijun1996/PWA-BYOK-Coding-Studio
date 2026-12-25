// IndexedDB storage for session logs (docs/ARCHITECTURE.md section 11). Events are added with `add`, never `put`.
import { localized, type Localized } from '../i18n';
import { SESSION_FORMAT_VERSION, type LogEvent } from './types';

export class SessionLogError extends Error {
  readonly localized?: () => string;
  constructor(
    readonly code: 'CONFLICT' | 'IO' | 'UNAVAILABLE',
    message: string | Localized,
  ) {
    super(typeof message === 'string' ? message : message.english);
    this.name = 'SessionLogError';
    if (typeof message !== 'string') this.localized = message.localized;
  }
}

export interface SessionInfo {
  id: string;
  workspaceId: string;
  createdAt: number;
}

export interface UsedSession extends SessionInfo {
  /** Time of its last event. */
  usedAt: number;
}

/** A session with at least one request, as the list of earlier conversations shows it. */
export interface Conversation extends UsedSession {
  firstMessage: LogEvent<'user/message'>['data']['message'];
}

const eventsOf = (sessionId: string) => IDBKeyRange.bound([sessionId, 0], [sessionId, Infinity]);

const DEFAULT_NAME = 'studio-sessions';

/** Wait for the transaction to commit, so a resolved promise means the write is durable. */
function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(toError(tx.error));
  });
}

function toError(e: DOMException | null): SessionLogError {
  if (e?.name === 'ConstraintError') return new SessionLogError('CONFLICT', localized('sessionError.duplicate'));
  return new SessionLogError('IO', localized('sessionError.idb', { message: String(e?.message ?? e) }));
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(toError(req.error));
  });
}

export class SessionDb {
  private constructor(private readonly db: IDBDatabase) {}

  static async open(name = DEFAULT_NAME): Promise<SessionDb> {
    if (typeof indexedDB === 'undefined') throw new SessionLogError('UNAVAILABLE', localized('sessionError.noIdb'));
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore('sessions', { keyPath: 'id' }).createIndex('workspaceId', 'workspaceId');
        d.createObjectStore('events', { keyPath: ['sessionId', 'seq'] });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(new SessionLogError('IO', localized('sessionError.open', { message: String(req.error?.message ?? req.error) })));
      req.onblocked = () => reject(new SessionLogError('IO', localized('sessionError.blocked')));
    });
    return new SessionDb(db);
  }

  close(): void {
    this.db.close();
  }

  /** Delete a whole database (tests). Close every connection to it first. */
  static async deleteDatabase(name: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(new SessionLogError('IO', localized('sessionError.delete')));
      req.onblocked = () => resolve();
    });
  }

  /** One transaction: the session record and its `session/start` event. */
  async createSession(workspaceId: string, now: number): Promise<SessionInfo> {
    const info: SessionInfo = { id: crypto.randomUUID(), workspaceId, createdAt: now };
    const start: LogEvent<'session/start'> = { seq: 1, type: 'session/start', time: now, data: { format: SESSION_FORMAT_VERSION, workspaceId } };
    const tx = this.db.transaction(['sessions', 'events'], 'readwrite');
    tx.objectStore('sessions').add(info);
    tx.objectStore('events').add({ sessionId: info.id, ...start });
    await committed(tx);
    return info;
  }

  /** Sessions of a workspace, last used first; creation time and id break ties deterministically. */
  async sessionsOf(workspaceId: string): Promise<UsedSession[]> {
    const tx = this.db.transaction(['sessions', 'events'], 'readonly');
    const all = await request<SessionInfo[]>(tx.objectStore('sessions').index('workspaceId').getAll(workspaceId));
    const used = await Promise.all(all.map(async (info) => {
      const last = await request(tx.objectStore('events').openCursor(eventsOf(info.id), 'prev'));
      return { ...info, usedAt: Math.max(info.createdAt, (last?.value as LogEvent | undefined)?.time ?? 0) };
    }));
    return used.sort((a, b) => b.usedAt - a.usedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  }

  /** The sessions somebody wrote in, last used first. Reads only the start of each log, because logs can be large. */
  async conversationsOf(workspaceId: string): Promise<Conversation[]> {
    const sessions = await this.sessionsOf(workspaceId);
    const store = this.db.transaction('events', 'readonly').objectStore('events');
    const found = await Promise.all(sessions.map((info) => new Promise<Conversation[]>((resolve, reject) => {
      const req = store.openCursor(eventsOf(info.id));
      req.onerror = () => reject(toError(req.error));
      req.onsuccess = () => {
        const event = req.result?.value as LogEvent | undefined;
        if (!event) resolve([]);
        else if (event.type === 'user/message') resolve([{ ...info, firstMessage: event.data.message }]);
        else req.result!.continue();
      };
    })));
    return found.flat();
  }

  async latestSession(workspaceId: string): Promise<SessionInfo | undefined> {
    return (await this.sessionsOf(workspaceId))[0];
  }

  async loadEvents(sessionId: string): Promise<LogEvent[]> {
    const tx = this.db.transaction('events', 'readonly');
    const rows = await request<(LogEvent & { sessionId: string })[]>(
      tx.objectStore('events').getAll(eventsOf(sessionId)),
    );
    return rows.map(({ sessionId: _s, ...event }) => event as LogEvent);
  }

  async append(sessionId: string, event: LogEvent): Promise<void> {
    const tx = this.db.transaction('events', 'readwrite');
    const done = committed(tx);
    try {
      tx.objectStore('events').add({ sessionId, ...event });
    } catch (e) {
      tx.abort();
      done.catch(() => {});
      throw new SessionLogError('IO', localized('sessionError.append', { message: String((e as Error).message) }));
    }
    await done;
  }

  /** One transaction: all of them are deleted or none. */
  async deleteSessions(sessionIds: string[]): Promise<void> {
    const tx = this.db.transaction(['sessions', 'events'], 'readwrite');
    for (const id of sessionIds) {
      tx.objectStore('sessions').delete(id);
      tx.objectStore('events').delete(eventsOf(id));
    }
    await committed(tx);
  }
}
