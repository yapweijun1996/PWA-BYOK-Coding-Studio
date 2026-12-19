/**
 * Full text of oversized tool results, kept in OPFS so the model sees only a preview and a locator.
 * It is a convenience cache for one session: losing it only loses the ability to page through old output.
 */
const ROOT = 'studio-spill';
const SAFE_ID = /^[a-z0-9-]{8,64}$/;

async function sessionDir(sessionId: string, create: boolean): Promise<FileSystemDirectoryHandle> {
  if (!SAFE_ID.test(sessionId)) throw new Error('Invalid session id');
  const root = await navigator.storage.getDirectory();
  const spill = await root.getDirectoryHandle(ROOT, { create });
  return spill.getDirectoryHandle(sessionId, { create });
}

export class SpillStore {
  constructor(private readonly sessionId: string) {}

  /** Returns the locator id, or undefined when the text could not be saved (the caller then keeps the result inline). */
  async save(text: string): Promise<string | undefined> {
    try {
      const id = crypto.randomUUID();
      const handle = await (await sessionDir(this.sessionId, true)).getFileHandle(id, { create: true });
      const writable = await handle.createWritable();
      await writable.write(text);
      await writable.close();
      return id;
    } catch {
      return undefined;
    }
  }

  async read(id: string): Promise<string | undefined> {
    if (!SAFE_ID.test(id)) return undefined;
    try {
      const handle = await (await sessionDir(this.sessionId, false)).getFileHandle(id);
      return await (await handle.getFile()).text();
    } catch {
      return undefined;
    }
  }

  /** Called when a session is deleted so its spill files do not outlive it. */
  static async purge(sessionId: string): Promise<void> {
    try {
      const root = await navigator.storage.getDirectory();
      const spill = await root.getDirectoryHandle(ROOT);
      await spill.removeEntry(sessionId, { recursive: true });
    } catch {
      // Nothing was spilled for this session.
    }
  }
}
