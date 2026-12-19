// A searchable list box: type to filter, arrow keys and Enter to choose, Escape to close. Single mode picks one value;
// multi mode toggles values shown as removable chips. Built on the ARIA 1.2 combobox pattern (input + listbox).
export interface ComboOption {
  value: string;
  text: string;
}

export interface ComboConfig {
  id: string;
  multi?: boolean;
  placeholder?: string;
}

const MAX_SHOWN = 100;
let counter = 0;

export class Combobox {
  readonly element: HTMLElement;
  readonly input: HTMLInputElement;
  onChange: () => void = () => undefined;
  private readonly chips: HTMLElement;
  private readonly list: HTMLElement;
  private options: ComboOption[] = [];
  private shown: ComboOption[] = [];
  private selected: string[] = [];
  private active = -1;
  private open = false;
  private typed = false;
  private readonly multi: boolean;

  constructor(host: HTMLElement, config: ComboConfig) {
    this.multi = Boolean(config.multi);
    const listId = `${config.id}-list-${counter++}`;
    this.element = host;
    host.classList.add('combo');
    this.chips = document.createElement('span');
    this.chips.className = 'combo-chips';
    this.input = document.createElement('input');
    this.input.id = config.id;
    this.input.type = 'text';
    this.input.autocomplete = 'off';
    this.input.spellcheck = false;
    this.input.placeholder = config.placeholder ?? '';
    this.input.setAttribute('role', 'combobox');
    this.input.setAttribute('aria-autocomplete', 'list');
    this.input.setAttribute('aria-expanded', 'false');
    this.input.setAttribute('aria-controls', listId);
    this.list = document.createElement('ul');
    this.list.id = listId;
    this.list.className = 'combo-list';
    this.list.setAttribute('role', 'listbox');
    if (this.multi) this.list.setAttribute('aria-multiselectable', 'true');
    this.list.hidden = true;
    host.append(this.chips, this.input, this.list);

    this.input.addEventListener('focus', () => { if (!this.input.disabled) { this.input.select(); this.show(false); } });
    this.input.addEventListener('click', () => { if (!this.open && !this.input.disabled) this.show(false); });
    this.input.addEventListener('input', () => this.show(true));
    this.input.addEventListener('keydown', (event) => this.key(event));
    // mousedown (not click) so the input keeps focus and the blur handler does not close the list first.
    this.list.addEventListener('mousedown', (event) => {
      event.preventDefault();
      const item = (event.target as HTMLElement).closest<HTMLElement>('[data-value]');
      if (item) this.choose(item.dataset.value!);
    });
    this.chips.addEventListener('click', (event) => {
      const button = (event.target as HTMLElement).closest<HTMLElement>('button[data-remove]');
      if (button) { this.selected = this.selected.filter((v) => v !== button.dataset.remove); this.renderChips(); this.onChange(); }
    });
    host.addEventListener('focusout', (event) => { if (!host.contains(event.relatedTarget as Node | null)) this.close(); });
  }

  get value(): string { return this.selected[0] ?? ''; }
  get values(): string[] { return [...this.selected]; }
  get disabled(): boolean { return this.input.disabled; }
  set disabled(value: boolean) {
    this.input.disabled = value;
    for (const b of this.chips.querySelectorAll('button')) b.disabled = value;
    if (value) this.close();
  }

  setOptions(options: readonly ComboOption[]): void {
    this.options = [...options];
    const known = new Set(this.options.map((o) => o.value));
    this.selected = this.selected.filter((v) => known.has(v));
    this.sync();
  }

  setSelected(values: readonly string[]): void {
    const known = new Set(this.options.map((o) => o.value));
    this.selected = values.filter((v) => known.has(v)).slice(0, this.multi ? values.length : 1);
    this.sync();
  }

  private labelOf(value: string): string { return this.options.find((o) => o.value === value)?.text ?? value; }

  private sync(): void {
    this.renderChips();
    if (this.open) this.show(this.typed);
  }

  private renderChips(): void {
    this.chips.replaceChildren();
    if (this.multi) {
      for (const value of this.selected) {
        const chip = document.createElement('span');
        chip.className = 'combo-chip';
        chip.append(this.labelOf(value));
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.dataset.remove = value;
        remove.textContent = '×';
        remove.setAttribute('aria-label', `Remove ${value}`);
        remove.disabled = this.input.disabled;
        chip.append(remove);
        this.chips.append(chip);
      }
      this.input.value = '';
    } else {
      this.input.value = this.selected[0] ?? '';
    }
  }

  private show(filter: boolean): void {
    this.typed = filter;
    const terms = filter ? this.input.value.toLowerCase().split(/\s+/).filter(Boolean) : [];
    const matches = this.options.filter((o) => terms.every((t) => o.text.toLowerCase().includes(t)));
    this.shown = matches.slice(0, MAX_SHOWN);
    this.list.replaceChildren(...this.shown.map((o, i) => {
      const li = document.createElement('li');
      li.id = `${this.list.id}-${i}`;
      li.setAttribute('role', 'option');
      li.dataset.value = o.value;
      li.textContent = o.text;
      li.setAttribute('aria-selected', String(this.selected.includes(o.value)));
      return li;
    }));
    if (matches.length > this.shown.length) {
      const more = document.createElement('li');
      more.className = 'combo-more';
      more.setAttribute('aria-hidden', 'true');
      more.textContent = `${matches.length - this.shown.length} more. Keep typing to narrow the list.`;
      this.list.append(more);
    }
    if (!matches.length) {
      const none = document.createElement('li');
      none.className = 'combo-more';
      none.textContent = 'No match';
      this.list.append(none);
    }
    this.active = filter ? (this.shown.length ? 0 : -1) : Math.max(0, this.shown.findIndex((o) => this.selected.includes(o.value)));
    if (!this.shown.length) this.active = -1;
    this.open = true;
    this.list.hidden = false;
    this.input.setAttribute('aria-expanded', 'true');
    this.mark();
  }

  private mark(): void {
    [...this.list.querySelectorAll<HTMLElement>('[role=option]')].forEach((li, i) => {
      li.classList.toggle('active', i === this.active);
      if (i === this.active) {
        this.input.setAttribute('aria-activedescendant', li.id);
        li.scrollIntoView?.({ block: 'nearest' });
      }
    });
    if (this.active < 0) this.input.removeAttribute('aria-activedescendant');
  }

  private close(): void {
    if (!this.open) return;
    this.open = false;
    this.list.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
    // Half-typed text that was never chosen is dropped: the box always shows what is really selected.
    this.input.value = this.multi ? '' : (this.selected[0] ?? '');
    this.typed = false;
  }

  private choose(value: string): void {
    if (this.multi) {
      this.selected = this.selected.includes(value) ? this.selected.filter((v) => v !== value) : [...this.selected, value];
      this.renderChips();
      this.show(false);
      this.input.focus();
    } else {
      this.selected = [value];
      this.renderChips();
      this.close();
    }
    this.onChange();
  }

  private key(event: KeyboardEvent): void {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!this.open) { this.show(false); return; }
      const n = this.shown.length;
      if (n) { this.active = (this.active + (event.key === 'ArrowDown' ? 1 : -1) + n) % n; this.mark(); }
    } else if (event.key === 'Enter') {
      if (this.open && this.active >= 0) { event.preventDefault(); this.choose(this.shown[this.active]!.value); }
    } else if (event.key === 'Escape') {
      if (this.open) { event.preventDefault(); event.stopPropagation(); this.close(); }
    } else if (event.key === 'Backspace' && this.multi && !this.input.value && this.selected.length) {
      this.selected = this.selected.slice(0, -1);
      this.renderChips();
      this.onChange();
    }
  }
}
