// The language picker in Settings. A new language is applied by reloading, unless that would lose work.
import { LANGUAGE_STORAGE_KEY, locale, readPreference, resolveLocale, t, type Key, type Preference } from './index';

/** `blocker` names what a reload would lose right now, if anything. */
export function initLanguageSetting(blocker: () => Key & `language.blocked${string}` | undefined): void {
  const picker = document.querySelector<HTMLSelectElement>('#language')!;
  const note = document.querySelector<HTMLElement>('#language-note')!;
  picker.value = readPreference();
  picker.onchange = () => {
    const preference = picker.value as Preference;
    note.textContent = '';
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, preference);
    } catch {
      note.textContent = t('language.notSaved');
      return;
    }
    if (resolveLocale(preference) === locale) return;
    const reason = blocker();
    if (reason) note.textContent = t(reason);
    else location.reload();
  };
}
