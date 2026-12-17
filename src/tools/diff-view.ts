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
