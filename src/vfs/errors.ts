import type { Localized } from '../i18n';

export type VfsErrorCode =
  | 'ACCESS_DENIED'
  | 'INVALID_PATH'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'LIMIT_EXCEEDED'
  | 'CASE_COLLISION'
  | 'NOT_TEXT'
  | 'INVALID_ARCHIVE'
  | 'IO';

/** Every VFS failure is a VfsError with a stable code, so callers never parse messages. */
export class VfsError extends Error {
  readonly code: VfsErrorCode;
  /** Present when the message has a translation for the user; `message` itself is always English. */
  readonly localized?: () => string;
  constructor(code: VfsErrorCode, message: string | Localized) {
    super(typeof message === 'string' ? message : message.english);
    this.name = 'VfsError';
    this.code = code;
    if (typeof message !== 'string') this.localized = message.localized;
  }
}
