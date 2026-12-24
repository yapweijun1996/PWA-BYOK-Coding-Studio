/** Size policy for text returned to the model. Pure, so it is shared by the dispatcher and the adapter. */
export const BOUNDS = {
  /** Largest chunk one read_file call returns. */
  readChunk: 32_000,
  /** Head share of a read_file preview; the tail gets the rest of readChunk. */
  readHead: 24_000,
  /** Largest tool result text sent to the model before the rest is spilled. */
  resultChars: 100_000,
  /** Diff text one write keeps in the session log, all its files together. */
  loggedDiff: 100_000,
  /** Head and tail kept inline when a result is spilled. */
  spillHead: 6_000,
  spillTail: 2_000,
} as const;

export interface BoundedText {
  head: string;
  tail: string;
  omitted: number;
}

/** Splits oversized text into head and tail without cutting a UTF-16 surrogate pair. */
export function headAndTail(text: string, head: number, tail: number): BoundedText {
  if (text.length <= head + tail) return { head: text, tail: '', omitted: 0 };
  let headEnd = head;
  let tailStart = text.length - tail;
  if (isHigh(text.charCodeAt(headEnd - 1))) headEnd--;
  if (isLow(text.charCodeAt(tailStart))) tailStart++;
  return { head: text.slice(0, headEnd), tail: text.slice(tailStart), omitted: tailStart - headEnd };
}

/** A read window [offset, offset + max) that never splits a surrogate pair at either edge. */
export function sliceWindow(text: string, offset: number, max: number): { content: string; start: number; end: number } {
  let start = Math.min(Math.max(0, offset), text.length);
  let end = Math.min(text.length, start + max);
  if (start > 0 && isLow(text.charCodeAt(start))) start--;
  if (end < text.length && isHigh(text.charCodeAt(end - 1))) end--;
  return { content: text.slice(start, end), start, end };
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
