/** The line of the new text where the first change is, or undefined when nothing changed. */
export function firstChangedLine(diff: string): number | undefined {
  const lines = diff.split('\n');
  const hunk = lines.findIndex((line) => line.startsWith('@@ '));
  const start = Number(/^@@ -\S+ \+(\d+)/.exec(lines[hunk] ?? '')?.[1]);
  if (!Number.isInteger(start)) return undefined;
  const context = lines.slice(hunk + 1).findIndex((line) => line.startsWith('+') || line.startsWith('-'));
  return context < 0 ? undefined : Math.max(1, start + context);
}

/** The text that the hunk of a deleted file removes. The diff engine starts a line after each LF, CRLF or lone CR. */
export function removedText(diff: string): string {
  const lines = diff.slice(diff.indexOf('\n', diff.indexOf('@@ ')) + 1);
  return lines.replace(/\n\\ No newline at end of file\n$/, '').replace(/(^|[\r\n])-/g, '$1');
}

/** `text` as it was before the hunks of `diff`, or undefined when they do not fit. */
export async function undoDiff(text: string, diff: string): Promise<string | undefined> {
  try {
    const { applyPatch, parsePatch, reversePatch } = await import('diff');
    const before = applyPatch(text, reversePatch(parsePatch(diff)[0]!), { autoConvertLineEndings: false });
    return before === false ? undefined : before;
  } catch {
    return undefined; // not loaded, or a lone CR: the engine ends a line there and this parser does not
  }
}

export function renderUnifiedDiff(target: HTMLPreElement, diff: string) {
  const content = document.createDocumentFragment();
  let inHunk = false;
  for (const line of diff.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    if (line.startsWith('@@ ')) inHunk = true;
    if (inHunk && (line.startsWith('+') || line.startsWith('-'))) {
      const change = document.createElement('span');
      change.className = line.startsWith('+') ? 'diff-added' : 'diff-removed';
      change.textContent = line;
      content.append(change);
    } else {
      content.append(line);
    }
  }
  target.replaceChildren(content);
}
