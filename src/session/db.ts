// IndexedDB storage for session logs (docs/ARCHITECTURE.md section 11). Events are added with `add`, never `put`.
import { SESSION_FORMAT_VERSION, type LogEvent } from './types';

export class SessionLogError extends Error {
  constructor(
    readonly code: 'CONFLICT' | 'IO' | 'UNAVAILABLE',
    message: string,
  ) {
    super(message);
    this.name = 'SessionLogError';
  }
}

export interface SessionInfo {
  id: string;
  workspaceId: string;
  createdAt: number;
}

const DEFAULT_NAME = 'studio-sessions';

/** Wait for the transaction to commit, so a resolved promise means the write is durable. */
function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(toError(tx.error));
  });
}

function toError(e: DOMException | null): SessionLogError {
  if (e?.name === 'ConstraintError') return new SessionLogError('CONFLICT', 'session event already exists (another tab or a bug wrote the same seq)');
  return new SessionLogError('IO', 'IndexedDB error: ' + String(e?.message ?? e));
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
    if (typeof indexedDB === 'undefined') throw new SessionLogError('UNAVAILABLE', 'IndexedDB is not available in this browser');
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore('sessions', { keyPath: 'id' }).createIndex('workspaceId', 'workspaceId');
        d.createObjectStore('events', { keyPath: ['sessionId', 'seq'] });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(new SessionLogError('IO', 'cannot open IndexedDB: ' + String(req.error?.message ?? req.error)));
      req.onblocked = () => reject(new SessionLogError('IO', 'IndexedDB open is blocked by another tab'));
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
      req.onerror = () => reject(new SessionLogError('IO', 'cannot delete IndexedDB database'));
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

  /** Sessions of a workspace, newest first; the id breaks createdAt ties deterministically. */
  async sessionsOf(workspaceId: string): Promise<SessionInfo[]> {
    const tx = this.db.transaction('sessions', 'readonly');
    const all = await request<SessionInfo[]>(tx.objectStore('sessions').index('workspaceId').getAll(workspaceId));
    return all.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  }

  async latestSession(workspaceId: string): Promise<SessionInfo | undefined> {
    return (await this.sessionsOf(workspaceId))[0];
  }

  async loadEvents(sessionId: string): Promise<LogEvent[]> {
    const tx = this.db.transaction('events', 'readonly');
    const rows = await request<(LogEvent & { sessionId: string })[]>(
      tx.objectStore('events').getAll(IDBKeyRange.bound([sessionId, 0], [sessionId, Infinity])),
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
      throw new SessionLogError('IO', 'cannot append: ' + String((e as Error).message));
    }
    await done;
  }

  async deleteSession(sessionId: string): Promise<void> {
    const tx = this.db.transaction(['sessions', 'events'], 'readwrite');
    tx.objectStore('sessions').delete(sessionId);
    tx.objectStore('events').delete(IDBKeyRange.bound([sessionId, 0], [sessionId, Infinity]));
    await committed(tx);
  }
}
