import { normalizePath } from '../vfs/path';

export const isHtmlPage = (path: string) => /\.html?$/i.test(path);

export function resolvePreviewPath(from: string, reference: string): string | undefined {
  const value = reference.trim();
  if (/^[\w+.-]+:|^\/\/|[\\\u0000-\u001f\u007f]/.test(value)) return;
  const raw = value.split(/[?#]/, 1)[0]!;
  if (!raw || raw.endsWith('/')) return;
  const path = raw.startsWith('/') ? [] : from.split('/').slice(0, -1);
  try {
    for (const part of raw.split('/')) {
      const segment = decodeURIComponent(part);
      if (!segment || segment === '.') continue;
      if (/[/\\\u0000-\u001f\u007f]/.test(segment)) return;
      if (segment === '..') {
        if (!path.length) return;
        path.pop();
      } else {
        path.push(segment);
      }
    }
    return normalizePath(path.join('/'));
  } catch {
    return;
  }
}
