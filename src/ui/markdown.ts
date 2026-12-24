// Markdown from the model, turned into DOM nodes. The text is untrusted: it can repeat anything a file or a web page said, and
// this page holds API keys. So `marked` only splits the text into tokens, every node is created here from an allowed set, and no
// HTML string is ever parsed: HTML in an answer is shown as text, images are never loaded, and links leave through http(s) or mailto.
import { Lexer, type MarkedToken, type Token, type Tokens } from 'marked';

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

function link(href: string, children: Child[]): Child[] {
  let url: URL;
  try {
    url = new URL(href); // no base: a relative link would leave the app for a page that does not exist
  } catch {
    return children;
  }
  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) return children;
  const anchor = el('a', children);
  anchor.href = url.href;
  anchor.title = url.href; // the text of a link can claim another address
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  return [anchor];
}

function table(token: Tokens.Table): Child {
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
    case 'space':
    case 'def': return [];
    case 'paragraph': return [el('p', nodes(token.tokens))];
    // The pane already has its own headings, so an answer starts below them.
    case 'heading': return [el(`h${Math.min(6, token.depth + 2)}` as 'h3', nodes(token.tokens))];
    case 'list': return [list(token)];
    case 'checkbox': return [token.checked ? '☑ ' : '☐ '];
    case 'blockquote': return [el('blockquote', nodes(token.tokens))];
    case 'code': return [el('pre', [el('code', [token.text])])];
    case 'table': return [table(token)];
    case 'hr': return [el('hr', [])];
    case 'strong': return [el('strong', nodes(token.tokens))];
    case 'em': return [el('em', nodes(token.tokens))];
    case 'del': return [el('del', nodes(token.tokens))];
    case 'codespan': return [el('code', [token.text])];
    case 'br': return [el('br', [])];
    case 'escape': return [token.text];
    case 'link': return link(token.href, nodes(token.tokens));
    case 'image': return link(token.href, [token.text || token.href]);
    case 'text': return token.tokens ? nodes(token.tokens) : [decode(token.text)];
    case 'html':
      if (/^<br\s*\/?>$/i.test(token.raw.trim())) return [el('br', [])]; // the usual line break inside a table cell
      return token.block ? [el('p', [token.raw.trim()], 'agent-plain')] : [token.raw];
    default: return [generic.raw];
  }
}

const nodes = (tokens: readonly Token[]): Child[] => tokens.flatMap(node);

/** Never throws: text that cannot be laid out is shown as it came. A single line break is kept, as in the plain text. */
export function renderMarkdown(source: string): HTMLElement {
  try {
    return el('div', nodes(new Lexer({ gfm: true, breaks: true }).lex(source)), 'agent-text');
  } catch (error) {
    console.warn('Answer shown without layout', error);
    return el('div', [source], 'agent-text agent-plain');
  }
}
