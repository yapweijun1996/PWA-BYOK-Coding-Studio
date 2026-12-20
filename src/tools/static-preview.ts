import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { readWorkspace } from '../vfs/read-lock';
import type { Workspace } from '../vfs/workspace';
import { previewAssets } from './preview-assets';
import { previewCss } from './preview-css';
import { INERT_CSP, SCRIPT_CSP } from './preview-bridge';
import { isHtmlPage, resolvePreviewPath } from './preview-path';

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
const isElement = (node: Node): node is Element => 'tagName' in node;
const tags = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br', 'button',
  'caption', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt',
  'em', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup',
  'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'nav', 'ol', 'p', 'pre', 'q', 'rp', 'rt',
  'ruby', 's', 'samp', 'section', 'small', 'span', 'strong', 'sub', 'summary', 'sup', 'table',
  'tbody', 'td', 'th', 'thead', 'tfoot', 'time', 'tr', 'u', 'ul', 'var', 'wbr',
]);
const voidTags = new Set(['br', 'col', 'hr', 'img', 'wbr']);
const globalAttributes = new Set(['id', 'class', 'dir', 'lang', 'title', 'role', 'aria-label', 'aria-hidden']);
const layoutAttributes = new Map<string, Set<string>>([
  ['img', new Set(['alt', 'width', 'height'])],
  ['ol', new Set(['start', 'reversed', 'type'])],
  ['li', new Set(['value'])],
  ['details', new Set(['open'])],
  ['time', new Set(['datetime'])],
  ['th', new Set(['scope', 'colspan', 'rowspan'])],
  ['td', new Set(['colspan', 'rowspan'])],
  ['col', new Set(['span'])],
  ['colgroup', new Set(['span'])],
]);
const encode = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const attribute = (node: Element, name: string) => node.attrs.find((attr) => !attr.namespace && attr.name === name)?.value;
const cssMarkup = (text: string, media = '') => `<style${media ? ` media="${encode(media)}"` : ''}>${text.replace(/<\/style/gi, '\\3c /style')}</style>`;

/** `project: false` keeps Studio's own script (for picking) but never runs the project's scripts. */
export type PreviewScripts = { bootstrap: string; project?: boolean; pick?: boolean };
const scriptTypes = new Set(['', 'text/javascript', 'application/javascript', 'module']);
const scriptMarkup = (text: string) => text.replace(/<\/script/gi, '<\\/script');
/** Runs `body` once the document has been parsed (immediately if it already has). */
const afterParsing = (body: string) => `{ const __run = () => { ${body}\n}; document.readyState === 'loading' ? addEventListener('DOMContentLoaded', __run) : __run(); }`;

/** With `scripts`, local classic and inline module scripts run in the sandbox. Without it the page is inert. */
export function buildStaticPreview(workspace: Workspace, entry: string, allowsPath: (path: string) => boolean, signal: AbortSignal, scripts?: PreviewScripts) {
  return readWorkspace(workspace, async () => {
    if (!isHtmlPage(entry) || !allowsPath(entry)) throw new Error('Choose an HTML file from this workspace.');
    const revision = workspace.revision;
    const diagnostics = new Set<string>();
    const pickSources = new Set<string>([entry]);
    const report = (text: string) => {
      if (diagnostics.size < 30) diagnostics.add(text);
      else diagnostics.add('Additional omissions are not shown.');
    };
    const assets = previewAssets(workspace, allowsPath, report, signal);
    const source = await assets.entry(entry);
    if (source === undefined) throw new Error([...diagnostics][0] ?? 'Could not read the selected page.');
    // In pick-only mode no project script runs, so <noscript> fallback content stays visible as in the inert preview.
    const projectScripts = Boolean(scripts) && scripts?.project !== false;
    const document = parse(source, { sourceCodeLocationInfo: true, scriptingEnabled: projectScripts });
    let nodes = 0;
    const emittedRuntimes = new Set<string>();

    async function children(element: Element, depth: number) {
      const parts: string[] = [];
      for (const child of element.childNodes) {
        if (nodes >= 8000) {
          report('Preview markup limit reached.');
          break;
        }
        parts.push(await render(child, depth + 1));
      }
      return parts.join('');
    }

    function stylesheet(text: string, from: string, context: 'stylesheet' | 'declarationList' | 'mediaQueryList' = 'stylesheet') {
      return previewCss(text, context, from, (ref, where) => assets.image(from, ref, where), report);
    }

    async function render(node: Node, depth: number): Promise<string> {
      signal.throwIfAborted();
      nodes++;
      if (depth > 64) {
        report('Deeply nested elements were omitted.');
        return '';
      }
      if ('value' in node && node.nodeName === '#text') return encode(node.value);
      if (!isElement(node)) return '';
      const tag = node.tagName;
      const from = `${entry}:${node.sourceCodeLocation?.startLine ?? 1}`;
      if (tag === 'noscript' && projectScripts) return '';
      if (tag === 'head' || tag === 'noscript' || tag === 'picture') return children(node, depth);
      if (tag === 'script' && scripts && scripts.project === false) {
        report(`${from}: omitted <script>`);
        return '';
      }
      if (tag === 'script' && scripts) {
        const kind = (attribute(node, 'type') ?? '').trim().toLowerCase();
        if (!scriptTypes.has(kind) || attribute(node, 'nomodule') !== undefined) {
          report(`${from}: omitted <script> of unsupported type`);
          return '';
        }
        const src = attribute(node, 'src');
        if (src !== undefined && (kind === 'module' || /\.(tsx?|jsx|mts|vue)$/i.test(src.split(/[?#]/, 1)[0]!))) {
          // Modules and TypeScript, JSX or Vue sources are compiled in the browser into one script.
          const path = resolvePreviewPath(entry, src);
          if (!path || !allowsPath(path)) {
            report(`${from}: blocked or unsupported resource`);
            return '';
          }
          const { compileProject } = await import('./project-compiler');
          const { runtimeSources } = await import('./preview-runtimes');
          const compiled = await compileProject(workspace, path, allowsPath, signal, report, { markSources: Boolean(scripts?.pick) });
          if (!compiled) return '';
          for (const sourcePath of compiled.sources) pickSources.add(sourcePath);
          // Check the script budget first so a rejected bundle never marks its runtimes as emitted.
          const code = assets.addScript(compiled.code, from);
          if (code === undefined) return '';
          const parts: string[] = [];
          for (const runtime of compiled.runtimes) {
            if (emittedRuntimes.has(runtime)) continue;
            emittedRuntimes.add(runtime);
            for (const text of await runtimeSources(runtime)) parts.push(`<script>${scriptMarkup(text)}</script>`);
          }
          // Modules run after parsing, so a bundle placed in <head> waits for the document.
          return `${parts.join('')}<script>${scriptMarkup(afterParsing(code))}</script>`;
        }
        const inline = node.childNodes.map((child) => 'value' in child ? child.value : '').join('');
        const code = src === undefined ? assets.addScript(inline, from) : await assets.script(entry, src, from);
        if (code === undefined) return '';
        if (kind === 'module' && /(^|[;\n])\s*(import|export)\b/.test(code)) report(`${from}: module imports are not supported in the sandbox`);
        if (kind !== 'module' && src !== undefined && attribute(node, 'defer') !== undefined && attribute(node, 'async') === undefined) {
          // A deferred classic script runs after parsing, in document order. Re-inserting it as a script element keeps its
          // declarations global, which a function wrapper would not (and CSP forbids eval).
          const run = `const s = document.createElement('script'); s.textContent = ${JSON.stringify(code)}; document.documentElement.appendChild(s); s.remove();`;
          return `<script>${scriptMarkup(afterParsing(run))}</script>`;
        }
        return `<script${kind === 'module' ? ' type="module"' : ''}>${scriptMarkup(code)}</script>`;
      }
      if (tag === 'title' || tag === 'meta') {
        if (tag === 'meta' && attribute(node, 'http-equiv') !== undefined) report(`${from}: omitted document directive`);
        return '';
      }
      if (tag === 'style' || tag === 'link') {
        const media = attribute(node, 'media');
        const mediaQuery = media === undefined ? '' : await stylesheet(media, entry, 'mediaQueryList');
        if (media && !mediaQuery) return '';
        if (tag === 'style') {
          const text = node.childNodes.map((child) => 'value' in child ? child.value : '').join('');
          return cssMarkup(await stylesheet(text, entry), mediaQuery);
        }
        const rel = attribute(node, 'rel')?.trim().toLowerCase().split(/\s+/) ?? [];
        if (!rel.includes('stylesheet') || rel.includes('alternate') || attribute(node, 'disabled') !== undefined) {
          report(`${from}: omitted <link>`);
          return '';
        }
        const sheet = await assets.stylesheet(entry, attribute(node, 'href') ?? '', from);
        return sheet ? cssMarkup(await stylesheet(sheet.source, sheet.path), mediaQuery) : '';
      }
      if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' || (!tags.has(tag) && tag !== 'html' && tag !== 'body')) {
        report(`${from}: omitted <${tag}>`);
        return tag === 'form' ? children(node, depth) : '';
      }
      const attrs: string[] = [];
      for (const { name, value, namespace } of node.attrs) {
        if (namespace) continue;
        if (globalAttributes.has(name) || layoutAttributes.get(tag)?.has(name)) {
          attrs.push(` ${name}="${encode(value)}"`);
        } else if (name === 'style') {
          attrs.push(` style="${encode(await stylesheet(value, entry, 'declarationList'))}"`);
        } else if (name.startsWith('on') || (tag === 'img' && name === 'srcset')) {
          report(`${from}: omitted ${name.startsWith('on') ? 'event handler' : name}`);
        }
      }
      if (scripts?.pick && tag !== 'html' && node.sourceCodeLocation) {
        attrs.push(` data-studio-src="${encode(entry)}:${node.sourceCodeLocation.startLine}:${node.sourceCodeLocation.startCol}"`);
      }
      if (tag === 'a' && attribute(node, 'href') !== undefined) report(`${from}: link navigation disabled`);
      if (tag === 'button') attrs.push(' type="button"');
      if (tag === 'img') {
        const data = await assets.image(entry, attribute(node, 'src') ?? '', from);
        if (data) attrs.push(` src="${data}"`);
      }
      if (tag === 'html') {
        const head = node.childNodes.find((child): child is Element => isElement(child) && child.tagName === 'head');
        const body = node.childNodes.find((child): child is Element => isElement(child) && child.tagName === 'body');
        if (!body) report('This document has no supported body.');
        return `<html${attrs.join('')}><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${scripts ? SCRIPT_CSP : INERT_CSP}"><meta name="viewport" content="width=device-width, initial-scale=1">${scripts ? `<script>${scriptMarkup(scripts.bootstrap)}</script>` : ''}`
          + `${head ? await children(head, depth + 1) : ''}</head>${body ? await render(body, depth + 1) : '<body></body>'}</html>`;
      }
      const inner = voidTags.has(tag) ? '' : await children(node, depth);
      return `<${tag}${attrs.join('')}>${inner}${voidTags.has(tag) ? '' : `</${tag}>`}`;
    }

    const html = document.childNodes.find(isElement);
    if (!html) throw new Error('The saved file has no HTML document.');
    const markup = '<!doctype html>' + await render(html, 0);
    signal.throwIfAborted();
    return { revision, markup, diagnostics: [...diagnostics], pickSources: [...pickSources] };
  }, signal);
}
