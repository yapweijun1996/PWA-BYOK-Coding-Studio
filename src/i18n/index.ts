// The language is fixed for the life of the page: switching it reloads (see setting.ts), so callers may use t() at module scope.
import { en } from './en';
import { zhCN } from './zh-CN';

export type Locale = 'en' | 'zh-CN';
export type Preference = 'system' | Locale;
export type Key = keyof typeof en;
export type Message = string | { one: string; other: string };

export const LANGUAGE_STORAGE_KEY = 'studio-language';
export const DICTIONARIES: Record<Locale, Record<Key, Message>> = { en, 'zh-CN': zhCN };

type Names<S> = S extends `${string}{${infer Name}}${infer Rest}` ? Name | Names<Rest> : never;
type Text<K extends Key> = (typeof en)[K] extends { other: infer Other } ? Other : (typeof en)[K];
export type Args<K extends Key> = [Names<Text<K>>] extends [never] ? [] : [Record<Names<Text<K>>, string | number>];
type Params = Record<string, string | number>;

/** The first Chinese or English entry wins, so the browser's own order of preference is respected. */
export function matchLocale(languages: readonly string[]): Locale {
  const first = languages.find((language) => /^(zh|en)\b/i.test(language));
  return first && /^zh/i.test(first) ? 'zh-CN' : 'en';
}

/** Anything unreadable or unknown means "follow the system". */
export function readPreference(): Preference {
  try {
    const stored = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    return stored === 'en' || stored === 'zh-CN' ? stored : 'system';
  } catch {
    return 'system';
  }
}

export const resolveLocale = (preference: Preference): Locale =>
  preference === 'system' ? matchLocale(navigator.languages ?? []) : preference;

export const locale: Locale = resolveLocale(readPreference());
/** For Intl. English stays `en-US`, the format the app always used. */
export const intlLocale = locale === 'en' ? 'en-US' : locale;
const plural = new Intl.PluralRules(intlLocale);

function render(target: Locale, key: Key, params?: Params): string {
  const message = DICTIONARIES[target][key];
  const text = typeof message === 'string' ? message
    : message[plural.select(Number(params?.count)) === 'one' ? 'one' : 'other'];
  return params ? text.replace(/\{(\w+)\}/g, (whole, name: string) => String(params[name] ?? whole)) : text;
}

export function t<K extends Key>(key: K, ...args: Args<K>): string {
  return render(locale, key, args[0] as Params | undefined);
}

/**
 * An error whose `message` stays English, because the model and the session log can receive it, and whose `localized` form is
 * what the user is shown (see errorText).
 */
export interface Localized { english: string; localized: () => string }
export function localized<K extends Key>(key: K, ...args: Args<K>): Localized {
  const params = args[0] as Params | undefined;
  // English plural forms are not needed here: no error message counts things.
  return { english: render('en', key, params), localized: () => render(locale, key, params) };
}

export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return (error as { localized?: () => string }).localized?.() ?? error.message;
}

export function applyDocumentLocale(): void {
  document.documentElement.lang = locale;
  document.title = t('app.documentTitle');
}
