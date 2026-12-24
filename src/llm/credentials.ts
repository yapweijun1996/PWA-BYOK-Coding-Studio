import { t } from '../i18n';
import type { KeyStore, SavedKey } from './key-store';

type Storage = Pick<KeyStore, 'save' | 'forgetAll'>;
type Loadable = Storage & Pick<KeyStore, 'loadReport'>;
type State = 'saving' | 'persisted' | 'failed' | 'memory-only';

/** Separate in-tab values from confirmed device writes. Never expose key material to the view. */
export class Credentials {
  readonly entries = new Map<string, SavedKey>();
  private states = new Map<string, State>();
  private unreadable = new Set<string>();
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
    this.message = this.clearing ? t('credentials.removing')
      : this.removalError ? t('credentials.removeFailed')
      : this.loadError ? t('credentials.readFailed')
      : this.unreadable.size ? t('credentials.unreadable')
      : states.includes('failed') ? t('credentials.updateFailed')
      : states.includes('saving') ? t('credentials.saving')
      : states.includes('memory-only') ? t('credentials.tabOnly')
      : note || (states.includes('persisted') ? t('credentials.persisted') : '');
    for (const listener of this.listeners) listener();
  }
  initialize(store?: Storage, entries = new Map<string, SavedKey>(), unreadable: readonly string[] = []) {
    this.store = store;
    this.unreadable = new Set(unreadable);
    for (const [id, value] of entries) {
      this.entries.set(id, value);
      this.states.set(id, 'persisted');
    }
    this.notify();
  }
  async load(store?: Loadable) {
    try {
      const report = await store?.loadReport();
      this.initialize(store, report?.entries, report?.unreadable);
    } catch {
      this.store = store;
      this.loadError = true;
      this.notify();
    }
  }
  /** True while a reload would lose a key: it is not, or not yet, written to the device. */
  get hasUnsaved() {
    return [...this.states.values()].some((state) => state !== 'persisted')
      || (this.loadError && [...this.entries.values()].some((entry) => entry.key.trim()));
  }
  get canForget() {
    return this.loadError || this.removalError || this.unreadable.size > 0 || this.states.size > 0;
  }
  /** Whether a key entered in this tab would be gone after a reload. */
  get unsaved() {
    return [...this.states.values()].some((state) => state !== 'persisted')
      || (this.loadError && [...this.entries.values()].some((entry) => entry.key.trim()));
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
      this.unreadable.delete(id);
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
      this.unreadable.clear();
      this.removalError = false;
      this.loadError = false;
      return true;
    } catch {
      this.removalError = true;
      return false;
    } finally {
      this.clearing = false;
      this.notify(this.store ? t('credentials.removed') : t('credentials.cleared'));
    }
  }
}

export const credentials = new Credentials();
