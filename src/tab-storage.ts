// What one tab remembers across its own reloads. Without storage (blocked by the browser) nothing is remembered.
export function stored(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
export function store(key: string, value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {}
}
