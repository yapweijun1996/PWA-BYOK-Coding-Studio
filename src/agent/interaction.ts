// The panel that blocks a run while the user answers a question or reviews a plan.
import { updateMarkdown } from '../ui/markdown';
import type { AskAnswer, AskSpec, Interaction } from './agent-tools';

export function createInteraction(panel: HTMLElement, onOpen: () => void = () => undefined): Interaction {
  return {
    ask(spec: AskSpec, signal?: AbortSignal): Promise<AskAnswer> {
      signal?.throwIfAborted();
      const title = document.createElement('h3');
      title.textContent = spec.title;
      title.tabIndex = -1;
      const parts: HTMLElement[] = [title];
      if (spec.body) {
        const body = document.createElement('div');
        updateMarkdown(body, spec.body);
        parts.push(body);
      }
      let input: HTMLTextAreaElement | undefined;
      if (spec.textLabel) {
        const label = document.createElement('label');
        label.textContent = spec.textLabel;
        input = document.createElement('textarea');
        input.rows = 2;
        label.append(input);
        parts.push(label);
      }
      return new Promise((resolve, reject) => {
        const finish = (answer: AskAnswer) => { clear(); resolve(answer); };
        const button = (label: string, answer: () => AskAnswer, option = false) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = label;
          if (option) b.dataset.option = '';
          b.onclick = () => finish(answer());
          return b;
        };
        const value = () => input?.value ?? '';
        const row = document.createElement('div');
        row.className = 'actions';
        for (const option of spec.options ?? []) row.append(button(option, () => ({ action: 'option', option, text: value() }), true));
        for (const action of spec.actions) {
          const b = button(action.label, () => ({ action: action.id, text: value() }));
          if (action.needsText) b.onclick = () => value().trim() ? finish({ action: action.id, text: value() }) : input?.focus();
          row.append(b);
        }
        parts.push(row);
        const onAbort = () => { clear(); reject(signal?.reason); };
        const clear = () => {
          signal?.removeEventListener('abort', onAbort);
          panel.hidden = true;
          panel.replaceChildren();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        panel.replaceChildren(...parts);
        panel.hidden = false;
        panel.scrollTop = 0; // the last question may have been scrolled
        onOpen();
        title.focus({ preventScroll: true });
      });
    },
  };
}
