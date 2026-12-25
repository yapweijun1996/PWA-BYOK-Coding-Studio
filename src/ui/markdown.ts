// Markdown from the model, turned into DOM nodes. The text is untrusted: it can repeat anything a file or a web page said, and
// this page holds API keys. So `marked` only splits the text into tokens, every node is created here from an allowed set, and no
// HTML string is ever parsed: HTML in an answer is shown as text, images are never loaded, and links leave through http(s) or mailto.
// A plan is approved from this layout, so nothing the model wrote may disappear: what has no place in it is shown as text.
// The one exception is the colouring of code: highlight.js writes its own markup around source text that it escapes.
import { Lexer, type MarkedToken, type Token, type Tokens } from 'marked';
import { t } from '../i18n';
import { highlightBlock } from '../tools/code-highlight';
import { copyOnClick } from './copy-button';

type Child = Node | string;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, children: Child[], className = ''): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...children);
  return element;
}

/** `&lt;` and friends. Only the reference itself is parsed, never the text around it. */
const decode = (text: string) => text.replace(/&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]{1,31});/gi,
  (reference) => new DOMParser().parseFromString(reference, 'text/html').documentElement.textContent || reference);

function link({ href, text, title }: Tokens.Link | Tokens.Image, children: Child[]): Child[] {
  let url: URL | undefined;
  try {
    url = new URL(href); // no base: a relative link would leave the app for a page that does not exist
  } catch {
    // Written out below.
  }
  const note = title ? ` “${title}”` : '';
  if (!url || !['http:', 'https:', 'mailto:'].includes(url.protocol)) return [...children, text === href ? note : ` (${href}${note})`];
  const anchor = el('a', children);
  if (!anchor.textContent?.trim()) anchor.append(url.href);
  anchor.href = url.href;
  anchor.title = url.href; // the text of a link can claim another address
  // Where a tooltip is not enough, the style sheet writes this behind the text. A bare address is not repeated.
  const bare = (address: string) => address.trim().replace(/^mailto:|\/$/g, '');
  if (bare(anchor.textContent ?? '') !== bare(url.href)) anchor.dataset.address = url.href;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  return [anchor, note];
}

function codeBlock(token: Tokens.Code): Child {
  const label = token.lang?.trim() ?? '';
  const code = el('code', [token.text]);
  void highlightBlock(code, label.split(/\s/)[0]!);
  const copy = el('button', [t('copy.code')], 'compact');
  copy.type = 'button';
  copyOnClick(copy, () => token.text, code);
  return el('div', [el('div', [el('span', [label]), copy], 'agent-code-bar'), el('pre', [code])], 'agent-code');
}

/** Markdown drops the cells of a row that is longer than the header, so such a table is shown as it came. */
function losesCells(token: Tokens.Table): boolean {
  const cellCount = (line: string) => line.replace(/\\./g, '').trim().replace(/^\||\|$/g, '').split('|').length;
  return token.raw.split('\n').some((line) => cellCount(line) > token.header.length);
}

function table(token: Tokens.Table): Child {
  if (losesCells(token)) return el('p', [token.raw.trim()], 'agent-plain');
  const row = (cells: Tokens.TableCell[], tag: 'th' | 'td') => el('tr', cells.map((cell) => {
    const element = el(tag, nodes(cell.tokens));
    if (cell.align) element.style.textAlign = cell.align;
    return element;
  }));
  return el('div', [el('table', [
    el('thead', [row(token.header, 'th')]),
    el('tbody', token.rows.map((cells) => row(cells, 'td'))),
  ])], 'agent-table');
}

function list(token: Tokens.List): Child {
  const items = token.items.map((item) => el('li', nodes(item.tokens), item.task ? 'task' : ''));
  if (!token.ordered) return el('ul', items);
  const ordered = el('ol', items);
  if (typeof token.start === 'number') ordered.start = token.start;
  return ordered;
}

function node(generic: Token): Child[] {
  const token = generic as MarkedToken;
  switch (token.type) {
    case 'space': return [];
    case 'def': return [el('p', [token.raw.trim()], 'agent-plain')];
    case 'paragraph': return [el('p', nodes(token.tokens))];
    // The pane already has its own headings, so an answer starts below them.
    case 'heading': return [el(`h${Math.min(6, token.depth + 2)}` as 'h3', nodes(token.tokens))];
    case 'list': return [list(token)];
    case 'checkbox': return [token.checked ? '☑ ' : '☐ '];
    case 'blockquote': return [el('blockquote', nodes(token.tokens))];
    case 'code': return [codeBlock(token)];
    case 'table': return [table(token)];
    case 'hr': return [el('hr', [])];
    case 'strong': return [el('strong', nodes(token.tokens))];
    case 'em': return [el('em', nodes(token.tokens))];
    case 'del': return [el('del', nodes(token.tokens))];
    case 'codespan': return [el('code', [token.text])];
    case 'br': return [el('br', [])];
    case 'escape': return [token.text];
    case 'link': return link(token, nodes(token.tokens));
    case 'image': return link(token, [token.text || token.href]);
    case 'text': return token.tokens ? nodes(token.tokens) : [decode(token.text)];
    case 'html':
      if (/^<br\s*\/?>$/i.test(token.raw.trim())) return [el('br', [])]; // the usual line break inside a table cell
      return token.block ? [el('p', [token.raw.trim()], 'agent-plain')] : [token.raw];
    default: return [generic.raw];
  }
}

const nodes = (tokens: readonly Token[]): Child[] => tokens.flatMap(node);

function words(generic: Token): string {
  const token = generic as MarkedToken;
  const inside = (tokens: readonly Token[]) => tokens.map(words).join('');
  switch (token.type) {
    case 'space': case 'hr': case 'br': return '\n';
    case 'paragraph': case 'heading': case 'blockquote': return `${inside(token.tokens)}\n`;
    case 'list': return `\n${token.items.map((item) => inside(item.tokens)).join('\n')}\n`;
    case 'checkbox': return '';
    case 'code': return `${token.text}\n`;
    case 'table': return losesCells(token) ? token.raw : `${[token.header, ...token.rows].map((cells) => cells.map((cell) => inside(cell.tokens)).join(' ')).join('\n')}\n`;
    case 'strong': case 'em': case 'del': return inside(token.tokens);
    case 'codespan': case 'escape': return token.text;
    case 'link': return token.text === token.href ? token.href : `${inside(token.tokens)} (${token.href})`;
    case 'image': return `${token.text} (${token.href})`;
    case 'text': return token.tokens ? inside(token.tokens) : decode(token.text);
    default: return generic.raw;
  }
}

/** The words of `source` as they are read on screen, without the signs of the layout. Code keeps every character. */
export function plainText(source: string): string {
  try {
    return new Lexer({ gfm: true, breaks: true }).lex(source).map(words).join('').trim();
  } catch {
    return source; // as `updateMarkdown` shows it
  }
}

/** Closes a code block that was cut off, so that text put after `source` does not become code. */
export function closeFence(source: string): string {
  const last = new Lexer({ gfm: true, breaks: true }).lex(source).at(-1);
  const fence = last?.type === 'code' ? /^ {0,3}(`{3,}|~{3,})/.exec(last.raw)?.[1] : undefined;
  if (!last || !fence) return source;
  const lines = last.raw.trimEnd().split('\n');
  return lines.length > 1 && lines.at(-1)!.trim().startsWith(fence) ? source : `${source}\n${fence}`;
}

/** The blocks an answer shows now: the token each came from, and its nodes. */
const blocks = new WeakMap<HTMLElement, { key: string; nodes: Node[] }[]>();

/**
 * Lays out `source` in `target`, which nothing else may change. An answer grows while it streams, so finished blocks keep their
 * nodes: a code block stays scrolled, selected and clickable. Never throws: text that cannot be laid out is shown as it came.
 */
export function updateMarkdown(target: HTMLElement, source: string): void {
  try {
    const before = blocks.get(target) ?? [];
    const tokens = new Lexer({ gfm: true, breaks: true }).lex(source); // a single line break is kept, as in the plain text
    const keys = tokens.map((token) => JSON.stringify(token));
    let same = 0;
    while (same < keys.length && keys[same] === before[same]?.key) same++;
    const added = tokens.slice(same).map((token, index) => ({
      key: keys[same + index]!,
      nodes: node(token).map((child) => typeof child === 'string' ? document.createTextNode(child) : child),
    }));
    for (const block of before.slice(same)) for (const old of block.nodes) target.removeChild(old);
    target.append(...added.flatMap((block) => block.nodes));
    target.className = 'agent-text';
    blocks.set(target, [...before.slice(0, same), ...added]);
  } catch (error) {
    console.warn('Answer shown without layout', error);
    blocks.delete(target);
    target.replaceChildren(source);
    target.className = 'agent-text agent-plain';
  }
}
