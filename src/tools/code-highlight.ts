/** File extensions, and the names models put on a code block. */
const languages = new Map([
  ['js', 'javascript'], ['mjs', 'javascript'], ['cjs', 'javascript'], ['jsx', 'javascript'],
  ['ts', 'typescript'], ['mts', 'typescript'], ['cts', 'typescript'], ['tsx', 'typescript'],
  ['html', 'xml'], ['htm', 'xml'], ['svg', 'xml'], ['xml', 'xml'],
  ['css', 'css'], ['json', 'json'], ['md', 'markdown'], ['markdown', 'markdown'], ['yaml', 'yaml'], ['yml', 'yaml'],
  ['javascript', 'javascript'], ['typescript', 'typescript'], ['vue', 'xml'],
  ['py', 'python'], ['python', 'python'], ['sql', 'sql'],
  ['sh', 'bash'], ['bash', 'bash'], ['zsh', 'bash'], ['shell', 'bash'],
]);
const MAX_CHARS = 64_000;

/** Colours one finished block of code; it stays plain when the language is unknown or the grammar chunk is unavailable. */
export async function highlightBlock(code: HTMLElement, name: string): Promise<void> {
  const language = languages.get(name.toLowerCase());
  const source = code.textContent ?? '';
  if (!language || !source || source.length > MAX_CHARS) return;
  try {
    (await import('./syntax-highlighter')).highlight(code, source, language);
  } catch {
    // The plain text is already shown.
  }
}

export function codeHighlight(input: HTMLTextAreaElement, layer: HTMLPreElement) {
  const code = layer.querySelector('code')!;
  let request = 0;
  let frame = 0;
  let composing = false;
  let currentPath = '';

  function hide() {
    request++;
    cancelAnimationFrame(frame);
    layer.hidden = true;
  }

  function syncScroll() {
    if (layer.hidden) return;
    layer.style.right = `${input.offsetWidth - input.clientWidth}px`;
    layer.style.bottom = `${input.offsetHeight - input.clientHeight}px`;
    layer.scrollTop = input.scrollTop;
    layer.scrollLeft = input.scrollLeft;
  }

  function update(path: string) {
    hide();
    currentPath = path;
    const dot = path.lastIndexOf('.');
    const language = dot > path.lastIndexOf('/') ? languages.get(path.slice(dot + 1).toLowerCase()) : undefined;
    const source = input.value;
    if (composing || !language || !source || source.length > MAX_CHARS) return;
    const expected = request;
    frame = requestAnimationFrame(async () => {
      try {
        const { highlight } = await import('./syntax-highlighter');
        if (expected !== request) return;
        highlight(code, source.endsWith('\n') ? source + '\n' : source, language);
        layer.hidden = false;
        syncScroll();
      } catch {
        // The textarea stays visible if the grammar chunk is unavailable.
      }
    });
  }

  input.addEventListener('compositionstart', () => {
    composing = true;
    hide();
  });
  input.addEventListener('compositionend', () => {
    composing = false;
    update(currentPath);
  });
  return { update, syncScroll };
}
