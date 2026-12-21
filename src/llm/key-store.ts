// Provider keys kept on this device so the user does not retype them. They are written to IndexedDB only encrypted:
// AES-GCM with a non-extractable CryptoKey that lives in the same database. This needs no passphrase, and a copy of the
// database file or a backup holds ciphertext and an unexportable key object. It does NOT defend against script running
// in this origin (it could ask the browser to decrypt), so the key is as exposed as it is while typed into the page.
export interface SavedKey {
  key: string;
  model: string;
  /** OpenRouter provider slugs chosen for `provider.only`; not secret. */
  providers?: string[];
}

const DB_NAME = 'studio-keys';
const KEYS = 'keys';
const WRAP = 'wrap';

const open = (name = DB_NAME) => new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore(KEYS);
    request.result.createObjectStore(WRAP);
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

const run = <T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, action: (s: IDBObjectStore) => IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    let tx: IDBTransaction;
    let request: IDBRequest<T>;
    try {
      tx = db.transaction(store, mode);
      request = action(tx.objectStore(store));
    } catch (error) {
      fail(error);
      return;
    }
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      resolve(request.result);
    };
    tx.onerror = () => fail(tx.error ?? request.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => fail(tx.error ?? new Error('IndexedDB transaction aborted'));
  });

async function wrapKey(db: IDBDatabase): Promise<CryptoKey> {
  // A readwrite transaction on one object store runs in creation order, so generating the candidate before the
  // transaction and choosing inside its get callback is atomic across tabs without depending on Web Locks.
  const candidate = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return new Promise<CryptoKey>((resolve, reject) => {
    let chosen: CryptoKey | undefined;
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    let tx: IDBTransaction;
    try {
      tx = db.transaction(WRAP, 'readwrite');
      const store = tx.objectStore(WRAP);
      const get = store.get('aes');
      get.onsuccess = () => {
        const existing = get.result as CryptoKey | undefined;
        chosen = existing ?? candidate;
        if (!existing) {
          const put = store.put(candidate, 'aes');
          put.onerror = () => fail(put.error);
        }
      };
      get.onerror = () => fail(get.error);
      tx.oncomplete = () => {
        if (settled) return;
        if (!chosen) return fail(new Error('Key wrapping transaction completed without a key'));
        settled = true;
        resolve(chosen);
      };
      tx.onerror = () => fail(tx.error ?? get.error ?? new Error('Key wrapping transaction failed'));
      tx.onabort = () => fail(tx.error ?? new Error('Key wrapping transaction aborted'));
    } catch (error) {
      fail(error);
    }
  });
}

const encode = (text: string) => new TextEncoder().encode(text);

export class KeyStore {
  private chain: Promise<void> = Promise.resolve();

  private constructor(private readonly db: IDBDatabase, private readonly aes: CryptoKey) {}

  /** Undefined when this browser cannot keep keys (no IndexedDB or WebCrypto): the app then keeps them in memory only. */
  static async open(dbName = DB_NAME): Promise<KeyStore | undefined> {
    try {
      if (!globalThis.indexedDB || !globalThis.crypto?.subtle) return undefined;
      const db = await open(dbName);
      return new KeyStore(db, await wrapKey(db));
    } catch {
      return undefined;
    }
  }

  /** Serialize mutations so a late save can never resurrect a key after forget/forgetAll. */
  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const next = this.chain.then(action);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }

  private async deleteRow(provider: string): Promise<void> {
    await run(this.db, KEYS, 'readwrite', (s) => s.delete(provider));
  }

  async save(provider: string, value: SavedKey): Promise<void> {
    return this.enqueue(async () => {
      if (!value.key.trim()) return this.deleteRow(provider);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.aes, encode(value.key));
      await run(this.db, KEYS, 'readwrite', (s) => s.put({ iv, data, model: value.model, providers: value.providers ?? [] }, provider));
    });
  }

  async forget(provider: string): Promise<void> {
    return this.enqueue(() => this.deleteRow(provider));
  }

  async forgetAll(): Promise<void> {
    return this.enqueue(async () => {
      await run(this.db, KEYS, 'readwrite', (s) => s.clear());
    });
  }

  /**
   * Reading must never delete stored credentials. A row that no longer decrypts is reported and kept, so one
   * stale row cannot hide the others; saving that provider again replaces it. Storage errors still throw.
   */
  async loadReport(): Promise<{ entries: Map<string, SavedKey>; unreadable: string[] }> {
    return this.enqueue(async () => {
      const entries = new Map<string, SavedKey>();
      const unreadable: string[] = [];
      const names = await run<IDBValidKey[]>(this.db, KEYS, 'readonly', (s) => s.getAllKeys());
      for (const name of names) {
        const row = await run<{ iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer; model: string; providers?: string[] } | undefined>(this.db, KEYS, 'readonly', (s) => s.get(name));
        if (!row) continue;
        try {
          const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: row.iv }, this.aes, row.data);
          entries.set(String(name), { key: new TextDecoder().decode(plain), model: row.model, providers: row.providers ?? [] });
        } catch {
          unreadable.push(String(name));
        }
      }
      return { entries, unreadable };
    });
  }

  async loadAll(): Promise<Map<string, SavedKey>> {
    return (await this.loadReport()).entries;
  }
}
