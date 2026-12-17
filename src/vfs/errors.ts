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
  constructor(code: VfsErrorCode, message: string) {
    super(message);
    this.name = 'VfsError';
    this.code = code;
  }
}
