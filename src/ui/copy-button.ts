import { t } from '../i18n';

/** Makes `button` copy `text()`. Without clipboard access `source`, which shows the text, is selected instead. */
export function copyOnClick(button: HTMLButtonElement, text: () => string, source: HTMLElement): void {
  const label = button.textContent;
  let reset: ReturnType<typeof setTimeout> | undefined;
  button.onclick = async () => {
    let outcome: string;
    try {
      await navigator.clipboard.writeText(text());
      outcome = t('copy.done');
    } catch {
      getSelection()?.selectAllChildren(source); // the user can still use the copy shortcut
      outcome = t('copy.selected');
    }
    button.textContent = outcome;
    clearTimeout(reset);
    reset = setTimeout(() => { button.textContent = label; }, 2000);
  };
}
