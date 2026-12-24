// System / Light / Dark. agent-workspace.html sets the first theme before paint; this keeps it current afterwards.
export const THEME_STORAGE_KEY = 'studio-theme';
export type ThemeSetting = 'system' | 'light' | 'dark';

const parse = (value: string | null): ThemeSetting => value === 'light' || value === 'dark' ? value : 'system';

export function readTheme(): ThemeSetting {
  try { return parse(localStorage.getItem(THEME_STORAGE_KEY)); } catch { return 'system'; }
}

export function initTheme(control: HTMLSelectElement): void {
  const prefersLight = matchMedia('(prefers-color-scheme: light)');
  // Held in memory too, so a choice still applies when storage is blocked or full.
  let setting = readTheme();
  const apply = () => {
    const root = document.documentElement;
    root.dataset.theme = setting === 'system' ? (prefersLight.matches ? 'light' : 'dark') : setting;
    control.value = setting;
    // The browser and installed-app chrome matches the header, which is painted with --panel.
    const header = getComputedStyle(root).getPropertyValue('--panel').trim();
    if (header) document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute('content', header);
  };
  control.addEventListener('change', () => {
    setting = parse(control.value);
    try { localStorage.setItem(THEME_STORAGE_KEY, setting); } catch { /* not remembered */ }
    apply();
  });
  prefersLight.addEventListener('change', apply);
  // Another tab changed or cleared the choice.
  window.addEventListener('storage', (event) => {
    if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
    setting = readTheme();
    apply();
  });
  apply();
}
