import { VfsError } from './errors';

const MAX_SEGMENT = 255;
const MAX_PATH = 1024;

/**
 * Canonical workspace path (PRD FS-02): relative, "/"-separated, NFC-normalized.
 * Rejects absolute paths, drive letters, backslashes, "..", NUL/control characters and over-long names.
 * "." segments and empty segments are dropped, so "a//./b" becomes "a/b".
 * The empty string is the workspace root and is only valid where the caller allows it.
 */
export function normalizePath(input: string, opts: { allowRoot?: boolean } = {}): string {
  if (typeof input !== 'string') throw new VfsError('INVALID_PATH', 'path must be a string');
  if (input.startsWith('/')) throw new VfsError('INVALID_PATH', 'absolute paths are not allowed');
  if (input.includes('\\')) throw new VfsError('INVALID_PATH', 'backslashes are not allowed');
  if (/^[A-Za-z]:/.test(input)) throw new VfsError('INVALID_PATH', 'drive letters are not allowed');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(input)) throw new VfsError('INVALID_PATH', 'control characters are not allowed');

  const out: string[] = [];
  for (const seg of input.normalize('NFC').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') throw new VfsError('INVALID_PATH', 'path traversal ("..") is not allowed');
    if (seg.length > MAX_SEGMENT) throw new VfsError('INVALID_PATH', `segment longer than ${MAX_SEGMENT}`);
    out.push(seg);
  }
  const path = out.join('/');
  if (path.length > MAX_PATH) throw new VfsError('INVALID_PATH', `path longer than ${MAX_PATH}`);
  if (path === '' && !opts.allowRoot) throw new VfsError('INVALID_PATH', 'empty path');
  return path;
}

/** Key used to detect names that differ only by letter case (FS-02 case-collision policy). */
export function collisionKey(path: string): string {
  return path.toLowerCase();
}
