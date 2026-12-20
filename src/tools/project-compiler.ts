import type { Workspace } from '../vfs/workspace';
import { resolvePreviewPath } from './preview-path';
import type { Runtime } from './preview-runtimes';

type Esbuild = typeof import('esbuild-wasm/esm/browser.js');
type Plugin = import('esbuild-wasm/esm/browser.js').Plugin;
type Loader = import('esbuild-wasm/esm/browser.js').Loader;

export type CompiledProject = { code: string; runtimes: Set<Runtime>; sources: string[] };

const LIMITS = { files: 300, fileBytes: 1_000_000, totalBytes: 6_000_000 };
const globals = new Map<string, { expression: string; runtime: Runtime }>([
  ['react', { expression: 'window.React', runtime: 'react' }],
  ['react-dom', { expression: 'window.ReactDOM', runtime: 'react' }],
  ['react-dom/client', { expression: 'window.ReactDOM', runtime: 'react' }],
  ['vue', { expression: 'window.Vue', runtime: 'vue' }],
]);
// The automatic JSX runtime, expressed over the inlined React so projects need no `import React`.
const jsxRuntime = `const R = window.React;
const mark = (props, source) => {
  if (!source || typeof source.fileName !== 'string') return props || {};
  const file = source.fileName.startsWith('ws:') ? source.fileName.slice(3) : source.fileName;
  const rest = { ...(props || {}) };
  delete rest.children;
  delete rest['data-studio-src'];
  rest['data-studio-src'] = file + ':' + source.lineNumber + ':' + source.columnNumber;
  if (props && 'children' in props) rest.children = props.children;
  return rest;
};
const make = (type, props, key) => {
  const { children, ...rest } = props || {};
  if (key !== undefined) rest.key = key;
  return Array.isArray(children) ? R.createElement(type, rest, ...children) : children === undefined ? R.createElement(type, rest) : R.createElement(type, rest, children);
};
const makeDev = (type, props, key, _static, source) => typeof type === 'string' ? make(type, mark(props, source), key) : make(type, props, key);
module.exports = { Fragment: R.Fragment, jsx: make, jsxs: make, jsxDEV: makeDev };`;
const loaders: [RegExp, Loader][] = [
  [/\.tsx$/i, 'tsx'], [/\.(ts|mts)$/i, 'ts'], [/\.jsx$/i, 'jsx'], [/\.(js|mjs)$/i, 'js'], [/\.json$/i, 'json'],
  [/\.css$/i, 'css'], [/\.(png|jpe?g|gif|webp)$/i, 'dataurl'],
];
const extensions = ['', '.ts', '.tsx', '.jsx', '.js', '.mjs', '.json', '.vue', '.css'];
const decoder = new TextDecoder('utf-8', { fatal: true });
let engine: Promise<Esbuild> | undefined;

function esbuild(): Promise<Esbuild> {
  engine ??= (async () => {
    const [module, wasm] = await Promise.all([import('esbuild-wasm/esm/browser.js'), import('esbuild-wasm/esbuild.wasm?url')]);
    await module.initialize({ wasmURL: wasm.default });
    return module;
  })();
  engine.catch(() => { engine = undefined; });
  return engine;
}

/** Bundles one entry and its local imports into a single script. Missing packages and unreadable files are reported, not fetched. */
export async function compileProject(
  workspace: Workspace, entry: string, allowsPath: (path: string) => boolean, signal: AbortSignal, report: (message: string) => void,
  options: { markSources?: boolean } = {},
): Promise<CompiledProject | undefined> {
  const runtimes = new Set<Runtime>();
  const sources = new Map<string, string | Uint8Array>();
  let total = 0;

  async function read(path: string): Promise<string | Uint8Array | undefined> {
    signal.throwIfAborted();
    const cached = sources.get(path);
    if (cached !== undefined) return cached;
    const stat = workspace.stat(path);
    if (stat?.type !== 'file' || !allowsPath(path)) return;
    if (stat.size > LIMITS.fileBytes || total + stat.size > LIMITS.totalBytes || sources.size >= LIMITS.files) {
      throw new Error(`Compile resource limit reached at ${path}`);
    }
    total += stat.size;
    const { bytes } = await workspace.readBytes(path);
    const content = /\.(png|jpe?g|gif|webp)$/i.test(path) ? bytes : decoder.decode(bytes);
    sources.set(path, content);
    return content;
  }

  const resolve = (importer: string, reference: string): string | undefined => {
    const base = resolvePreviewPath(importer, reference);
    if (!base) return;
    for (const candidate of [...extensions.map((ext) => base + ext), ...extensions.slice(1).map((ext) => `${base}/index${ext}`)]) {
      const stat = workspace.stat(candidate);
      if (stat?.type === 'file') return candidate;
    }
  };

  const plugin: Plugin = {
    name: 'workspace',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return { path: args.path, namespace: 'ws' };
        if (args.path === 'react/jsx-runtime' || args.path === 'react/jsx-dev-runtime') {
          runtimes.add('react');
          return { path: 'jsx-runtime', namespace: 'jsx' };
        }
        const known = globals.get(args.path);
        if (known) {
          runtimes.add(known.runtime);
          return { path: args.path, namespace: 'global' };
        }
        // In CSS, url(img/bg.png) and @import "base.css" are relative to the stylesheet.
        if (args.kind === 'url-token' || args.kind === 'import-rule') {
          if (/^[a-z][a-z0-9+.-]*:/i.test(args.path) || args.path.startsWith('//')) return { path: args.path, external: true };
          if (!args.path.startsWith('.') && !args.path.startsWith('/')) {
            const relative = resolve(args.importer, './' + args.path);
            if (relative) return { path: relative, namespace: 'ws' };
          }
        }
        if (args.path.startsWith('.') || args.path.startsWith('/')) {
          const path = resolve(args.importer, args.path);
          if (path) return { path, namespace: 'ws' };
          return { errors: [{ text: `Missing file: ${args.path}` }] };
        }
        return { errors: [{ text: `Missing import: ${args.path} (packages are not installed; only react, react-dom and vue are provided)` }] };
      });
      build.onLoad({ filter: /.*/, namespace: 'jsx' }, () => ({ contents: jsxRuntime, loader: 'js' }));
      build.onLoad({ filter: /.*/, namespace: 'global' }, (args) => ({ contents: `module.exports = ${globals.get(args.path)!.expression};`, loader: 'js' }));
      build.onLoad({ filter: /.*/, namespace: 'ws' }, async (args) => {
        const source = await read(args.path);
        if (source === undefined) return { errors: [{ text: `Unreadable or protected file: ${args.path}` }] };
        if (typeof source !== 'string') return { contents: source, loader: 'dataurl' as const };
        if (args.path.endsWith('.vue')) return vue(args.path, source);
        const loader = loaders.find(([pattern]) => pattern.test(args.path))?.[1];
        return loader ? { contents: source, loader } : { errors: [{ text: `Unsupported file type: ${args.path}` }] };
      });
    },
  };

  async function vue(path: string, source: string) {
    runtimes.add('vue');
    const sfc = await import('@vue/compiler-sfc');
    const { descriptor, errors } = sfc.parse(source, { filename: path });
    if (errors.length) return { errors: errors.map((error) => ({ text: error.message })) };
    const id = Array.from(path).reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 7).toString(16);
    const scoped = descriptor.styles.some((style) => style.scoped);
    const lang = descriptor.scriptSetup?.lang ?? descriptor.script?.lang;
    const templateLineOffset = descriptor.template ? descriptor.template.loc.start.line - 1 : 0;
    // Mark intrinsic Vue elements with their SFC source position so Pick can map rendered DOM back to source.
    const annotateVue = (node: { type?: number; tagType?: number; loc?: { start: { line: number; column: number } }; props?: unknown[] }) => {
      if (!options.markSources || node.type !== 1 || node.tagType !== 0 || !node.loc || !Array.isArray(node.props)) return;
      node.props = (node.props as { name?: string }[]).filter((prop) => prop.name !== 'data-studio-src');
      const line = templateLineOffset + node.loc.start.line;
      node.props.unshift({
        type: 6, name: 'data-studio-src', nameLoc: node.loc.start,
        value: { type: 2, content: `${path}:${line}:${node.loc.start.column}`, loc: node.loc.start },
        loc: node.loc.start,
      });
    };
    const compilerOptions = {
      scopeId: scoped ? `data-v-${id}` : undefined,
      expressionPlugins: lang === 'ts' ? ['typescript' as const] : undefined,
      nodeTransforms: options.markSources ? [annotateVue as never] : undefined,
    };
    const css = descriptor.styles.map((style) => sfc.compileStyle({ source: style.content, filename: path, id: `data-v-${id}`, scoped: style.scoped }).code).join('\n');
    const tail = scoped ? `\nexport default Object.assign(__vue_main, { __scopeId: 'data-v-${id}' });` : '\nexport default __vue_main;';
    let body: string;
    if (descriptor.scriptSetup) {
      // <script setup> inlines the template into setup(), so the render function is already part of the component.
      const script = sfc.compileScript(descriptor, { id, inlineTemplate: true, templateOptions: { scoped, id, compilerOptions } });
      body = script.content.replace('export default', 'const __vue_main =');
    } else {
      // Plain <script> and template-only components: compile the template separately and attach its render function.
      const script = descriptor.script ? sfc.compileScript(descriptor, { id }) : undefined;
      body = script ? script.content.replace('export default', 'const __vue_main =') : 'const __vue_main = {};';
      if (descriptor.template) {
        const template = sfc.compileTemplate({
          source: descriptor.template.content, filename: path, id, scoped, ast: descriptor.template.ast,
          compilerOptions: { ...compilerOptions, bindingMetadata: script?.bindings },
        });
        if (template.errors.length) return { errors: template.errors.map((error) => ({ text: typeof error === 'string' ? error : error.message })) };
        body += `\n${template.code.replace('export function render', 'function __vue_render')}\n__vue_main.render = __vue_render;`;
      }
    }
    const code = `${body}${tail}\n{ const s = document.createElement('style'); s.textContent = ${JSON.stringify(css)}; document.head.append(s); }`;
    return { contents: code, loader: lang === 'ts' ? ('ts' as const) : ('js' as const) };
  }

  try {
    const tool = await esbuild();
    signal.throwIfAborted();
    const result = await tool.build({
      entryPoints: [entry], outdir: 'out', bundle: true, write: false, format: 'iife', target: 'es2020', jsx: 'automatic',
      jsxDev: Boolean(options.markSources),
      define: { 'process.env.NODE_ENV': '"production"' }, legalComments: 'none', logLevel: 'silent', plugins: [plugin],
    });
    signal.throwIfAborted();
    const js = result.outputFiles.find((file) => file.path.endsWith('.js'))?.text ?? '';
    const css = result.outputFiles.filter((file) => file.path.endsWith('.css')).map((file) => file.text).join('\n');
    return { code: css ? `${js}\n{ const s = document.createElement('style'); s.textContent = ${JSON.stringify(css)}; document.head.append(s); }` : js, runtimes, sources: [...sources.keys()] };
  } catch (error) {
    if (signal.aborted) throw error;
    const failures = (error as { errors?: { text: string; location?: { file: string; line: number } }[] }).errors;
    if (failures?.length) {
      for (const failure of failures.slice(0, 5)) report(`${entry}: ${failure.text}${failure.location ? ` (${failure.location.file}:${failure.location.line})` : ''}`);
    } else {
      report(`${entry}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
