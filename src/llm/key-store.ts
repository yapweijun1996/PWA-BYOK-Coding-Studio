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

const open = () => new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open(DB_NAME, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore(KEYS);
    request.result.createObjectStore(WRAP);
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

const run = <T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, action: (s: IDBObjectStore) => IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    const request = action(db.transaction(store, mode).objectStore(store));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

async function wrapKey(db: IDBDatabase): Promise<CryptoKey> {
  const existing = await run<CryptoKey | undefined>(db, WRAP, 'readonly', (s) => s.get('aes'));
  if (existing) return existing;
  const created = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await run(db, WRAP, 'readwrite', (s) => s.put(created, 'aes'));
  return created;
}

const encode = (text: string) => new TextEncoder().encode(text);

export class KeyStore {
  private constructor(private readonly db: IDBDatabase, private readonly aes: CryptoKey) {}

  /** Undefined when this browser cannot keep keys (no IndexedDB or WebCrypto): the app then keeps them in memory only. */
  static async open(): Promise<KeyStore | undefined> {
    try {
      if (!globalThis.indexedDB || !globalThis.crypto?.subtle) return undefined;
      const db = await open();
      return new KeyStore(db, await wrapKey(db));
    } catch {
      return undefined;
    }
  }

  async save(provider: string, value: SavedKey): Promise<void> {
    if (!value.key.trim()) return this.forget(provider);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.aes, encode(value.key));
    await run(this.db, KEYS, 'readwrite', (s) => s.put({ iv, data, model: value.model, providers: value.providers ?? [] }, provider));
  }

  async forget(provider: string): Promise<void> {
    await run(this.db, KEYS, 'readwrite', (s) => s.delete(provider));
  }

  async forgetAll(): Promise<void> {
    await run(this.db, KEYS, 'readwrite', (s) => s.clear());
  }

  /** Every saved provider; an entry that no longer decrypts is dropped. */
  async loadAll(): Promise<Map<string, SavedKey>> {
    const out = new Map<string, SavedKey>();
    const names = await run<IDBValidKey[]>(this.db, KEYS, 'readonly', (s) => s.getAllKeys());
    for (const name of names) {
      try {
        const row = await run<{ iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer; model: string; providers?: string[] }>(this.db, KEYS, 'readonly', (s) => s.get(name));
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: row.iv }, this.aes, row.data);
        out.set(String(name), { key: new TextDecoder().decode(plain), model: row.model, providers: row.providers ?? [] });
      } catch {
        await this.forget(String(name)).catch(() => undefined);
      }
    }
    return out;
  }
}
