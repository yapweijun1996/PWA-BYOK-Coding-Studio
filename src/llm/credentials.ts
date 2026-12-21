import type { KeyStore, SavedKey } from './key-store';

type Storage = Pick<KeyStore, 'save' | 'forgetAll'>;
type State = 'saving' | 'persisted' | 'failed' | 'memory-only';

/** Separate in-tab values from confirmed device writes. Never expose key material to the view. */
export class Credentials {
  readonly entries = new Map<string, SavedKey>();
  private states = new Map<string, State>();
  private listeners = new Set<() => void>();
  private store?: Storage;
  private message = '';
  private removalError = false;
  private loadError = false;
  clearing = false;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  status = () => this.message;
  private notify(note = '') {
    const states = [...this.states.values()];
    this.message = this.clearing ? 'Removing saved keys…'
      : this.removalError ? 'Could not remove saved keys. Device copies may remain. Retry removal.'
      : this.loadError ? 'Could not read device keys. Reload to retry or remove saved keys.'
      : states.includes('failed') ? 'Key storage update failed. Device copies may be outdated. Retry or remove saved keys.'
      : states.includes('saving') ? 'Saving key settings…'
      : states.includes('memory-only') ? 'Keys are kept in this tab only. Device storage is unavailable.'
      : note || (states.includes('persisted') ? 'Keys saved encrypted on this device.' : '');
    for (const listener of this.listeners) listener();
  }
  initialize(store?: Storage, entries = new Map<string, SavedKey>()) {
    this.store = store;
    for (const [id, value] of entries) {
      this.entries.set(id, value);
      this.states.set(id, 'persisted');
    }
    this.notify();
  }
  async load(store?: KeyStore) {
    try {
      this.initialize(store, await store?.loadAll());
    } catch {
      this.store = store;
      this.loadError = true;
      this.notify();
    }
  }
  get canForget() {
    return this.loadError || this.removalError || this.states.size > 0;
  }
  async remember(id: string, entry: SavedKey) {
    if (this.clearing) return;
    this.entries.set(id, entry);
    if (this.loadError) return;
    if (!this.store) {
      if (entry.key.trim()) this.states.set(id, 'memory-only');
      else this.states.delete(id);
      this.notify();
      return;
    }
    this.states.set(id, 'saving');
    this.notify();
    try {
      await this.store.save(id, entry);
      if (this.entries.get(id) !== entry) return;
      if (entry.key.trim()) this.states.set(id, 'persisted');
      else this.states.delete(id);
    } catch {
      if (this.entries.get(id) !== entry) return;
      this.states.set(id, 'failed');
    }
    this.notify();
  }
  async forgetAll(): Promise<boolean> {
    if (this.clearing) return false;
    this.clearing = true;
    this.notify();
    try {
      await this.store?.forgetAll();
      this.entries.clear();
      this.states.clear();
      this.removalError = false;
      this.loadError = false;
      return true;
    } catch {
      this.removalError = true;
      return false;
    } finally {
      this.clearing = false;
      this.notify(this.store ? 'Saved keys removed from this device.' : 'Keys cleared from this tab. Device storage was not verified.');
    }
  }
}

export const credentials = new Credentials();
