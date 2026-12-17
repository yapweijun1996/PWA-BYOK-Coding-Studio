// M3 discovery: can the browser alone turn TypeScript, React and Vue fixtures into a rendered page?
// Compiles with esbuild-wasm and the Vue SFC compiler, then renders in the S6-gated sandbox frame.
// Everything is measured in this browser; nothing here is a claim about other browsers.
// @ts-nocheck - evaluation harness, not product code.
import * as esbuild from 'esbuild-wasm/esm/browser.js';
import wasmUrl from 'esbuild-wasm/esbuild.wasm?url';
import reactSource from '../node_modules/react/umd/react.production.min.js?raw';
import reactDomSource from '../node_modules/react-dom/umd/react-dom.production.min.js?raw';
import vueSource from '../node_modules/vue/dist/vue.global.prod.js?raw';
import * as sfc from '@vue/compiler-sfc';
import { Bridge, projectBootstrap, SCRIPT_CSP } from './tools/preview-bridge';

type Files = Record<string, string>;
type Fixture = { name: string; entry: string; files: Files; runtimes: ('react' | 'vue')[]; body: string; editFrom: string; editTo: string };
const rows: string[] = [];
const failures: string[] = [];
const out = document.getElementById('result')!;
const bridge = new Bridge();
let generation = 0;
const log = (line: string) => { rows.push(line); out.textContent = rows.join('\n'); };
const heap = () => Math.round(((performance as any).memory?.usedJSHeapSize ?? 0) / 1048576);
const ms = (value: number) => `${Math.round(value)} ms`;
const escapeScript = (text: string) => text.replace(/<\/script/gi, '<\\/script');

const FIXTURES: Fixture[] = [
  {
    name: 'typescript', entry: 'main.ts', runtimes: [], editFrom: 'Step.One', editTo: 'Step.Two',
    body: '<main><h1>TypeScript fixture</h1><button id="inc" type="button">Add</button> <span id="count">0</span></main>',
    files: {
      'main.ts': `interface Counter { count: number }
enum Step { One = 1, Two = 2 }
const state: Counter = { count: 0 };
const label = document.getElementById('count') as HTMLElement;
document.getElementById('inc')!.addEventListener('click', () => {
  state.count += Step.One;
  label.textContent = String(state.count);
});
export {};`,
    },
  },
  {
    name: 'react', entry: 'main.tsx', runtimes: ['react'], editFrom: 'n + 1', editTo: 'n + 2',
    body: '<div id="root"></div>',
    files: {
      'App.tsx': `import React, { useState } from 'react';
export function App({ label }: { label: string }) {
  const [n, setN] = useState<number>(0);
  return <main><h1>{label}</h1><button id="inc" type="button" onClick={() => setN(n + 1)}>Add</button> <span id="count">{n}</span></main>;
}`,
      'main.tsx': `import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
createRoot(document.getElementById('root')!).render(<App label="React fixture" />);`,
    },
  },
  {
    name: 'vue', entry: 'main.ts', runtimes: ['vue'], editFrom: 'count++', editTo: 'count += 2',
    body: '<div id="root"></div>',
    files: {
      'App.vue': `<script setup lang="ts">
import { ref } from 'vue';
const props = defineProps<{ label: string }>();
const count = ref<number>(0);
</script>
<template><main><h1>{{ props.label }}</h1><button id="inc" type="button" @click="count++">Add</button> <span id="count">{{ count }}</span></main></template>
<style scoped>h1 { color: rgb(38, 102, 68); }</style>`,
      'main.ts': `import { createApp } from 'vue';
import App from './App.vue';
createApp(App, { label: 'Vue fixture' }).mount('#root');`,
    },
  },
];

const globals = { react: 'window.React', 'react-dom': 'window.ReactDOM', 'react-dom/client': 'window.ReactDOM', vue: 'window.Vue' };
const loaderFor = (path: string) => path.endsWith('.tsx') ? 'tsx' : path.endsWith('.ts') ? 'ts' : path.endsWith('.json') ? 'json' : path.endsWith('.css') ? 'css' : /\.(png|jpe?g|gif|webp)$/.test(path) ? 'dataurl' : 'js';

function plugin(files: Files) {
  const resolve = (from: string, ref: string) => {
    const base = from.includes('/') ? from.slice(0, from.lastIndexOf('/') + 1) : '';
    const target = (base + ref.replace(/^\.\//, ''));
    return [target, `${target}.ts`, `${target}.tsx`, `${target}.js`, `${target}.json`].find((path) => path in files);
  };
  return {
    name: 'virtual-workspace',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return { path: args.path, namespace: 'ws' };
        if (args.path in globals) return { path: args.path, namespace: 'global' };
        if (args.path.startsWith('.')) {
          const path = resolve(args.importer, args.path);
          if (path) return { path, namespace: 'ws' };
        }
        return { errors: [{ text: `Missing import: ${args.path}` }] };
      });
      build.onLoad({ filter: /.*/, namespace: 'global' }, (args) => ({ contents: `module.exports = ${globals[args.path]};`, loader: 'js' }));
      build.onLoad({ filter: /.*/, namespace: 'ws' }, async (args) => {
        const source = files[args.path];
        if (source === undefined) return { errors: [{ text: `Missing file: ${args.path}` }] };
        if (!args.path.endsWith('.vue')) return { contents: source, loader: loaderFor(args.path) };
        const { descriptor, errors } = sfc.parse(source, { filename: args.path });
        if (errors.length) return { errors: errors.map((error) => ({ text: String(error.message) })) };
        const id = 'v' + args.path.length.toString(16);
        const scoped = descriptor.styles.some((style) => style.scoped);
        const script = sfc.compileScript(descriptor, { id, inlineTemplate: true, templateOptions: { scoped, id, compilerOptions: { scopeId: scoped ? `data-v-${id}` : undefined } } });
        const css = descriptor.styles.map((style) => sfc.compileStyle({ source: style.content, filename: args.path, id: `data-v-${id}`, scoped: style.scoped }).code).join('\n');
        const scopeId = scoped ? `\nexport default Object.assign(__vue_main, { __scopeId: 'data-v-${id}' });` : '\nexport default __vue_main;';
        const code = script.content.replace('export default', 'const __vue_main =')
          + `${scopeId}\n{ const s = document.createElement('style'); s.textContent = ${JSON.stringify(css)}; document.head.append(s); }`;
        return { contents: code, loader: script.lang === 'ts' || descriptor.scriptSetup?.lang === 'ts' ? 'ts' : 'js' };
      });
    },
  };
}

async function compile(files: Files, entry: string) {
  const result = await esbuild.build({
    entryPoints: [entry], outdir: 'out', bundle: true, write: false, format: 'iife', target: 'es2020', jsx: 'transform',
    plugins: [plugin(files)], logLevel: 'silent',
  });
  const css = result.outputFiles.filter((file) => file.path.endsWith('.css')).map((file) => file.text).join('\n');
  const js = result.outputFiles.find((file) => file.path.endsWith('.js')).text;
  return css ? `${js}\n{ const s = document.createElement('style'); s.textContent = ${JSON.stringify(css)}; document.head.append(s); }` : js;
}

function frameDocument(fixture: Fixture, bundle: string, session) {
  const runtimes = fixture.runtimes.flatMap((name) => name === 'react' ? [reactSource, reactDomSource] : [vueSource])
    .map((text) => `<script>${escapeScript(text)}</script>`).join('\n');
  const probe = `(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(120);
    const click = document.getElementById('inc');
    if (click) click.click();
    await wait(120);
    const heading = document.querySelector('h1');
    send('result', JSON.stringify({ heading: heading && heading.textContent, count: document.getElementById('count') && document.getElementById('count').textContent, color: heading && getComputedStyle(heading).color }));
  })();`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SCRIPT_CSP}"></head><body>${fixture.body}
<script>${escapeScript(projectBootstrap(session))}</script>
${runtimes}
<script>${escapeScript(bundle)}</script>
<script>${probe.replace(/const send/, 'const send_')}</script></body></html>`;
}

async function render(fixture: Fixture, bundle: string) {
  const session = bridge.create(++generation);
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.style.cssText = 'position:fixed;top:0;right:0;width:260px;height:120px;border:1px solid #444;background:#fff';
  // The probe shares the bridge sender from projectBootstrap's closure, so it declares its own below.
  const sender = `const cfg = ${JSON.stringify({ channel: session.channel, nonce: session.nonce, gen: session.gen })}; let seq = 100; const send = (type, data) => parent.postMessage({ v: 1, channel: cfg.channel, nonce: cfg.nonce, gen: cfg.gen, seq: ++seq, type, data }, '*');`;
  frame.srcdoc = frameDocument(fixture, bundle, session).replace('<script>(async () => {', `<script>${sender}\n(async () => {`).replace('send_', 'send');
  const started = performance.now();
  document.body.append(frame);
  bridge.attach(frame, session);
  const t0 = performance.now();
  while (!session.results.length && performance.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 20));
  const elapsed = performance.now() - started;
  const result = session.results[0] ? JSON.parse(session.results[0]) : undefined;
  const log_ = [...session.log];
  bridge.detach(session);
  frame.remove();
  return { elapsed, result, log: log_ };
}

async function main() {
  const baseHeap = heap();
  const t0 = performance.now();
  await esbuild.initialize({ wasmURL: wasmUrl, worker: false });
  const initMs = performance.now() - t0;
  const wasmBytes = (await (await fetch(wasmUrl)).arrayBuffer()).byteLength;
  log(`esbuild-wasm ${esbuild.version}: initialize ${ms(initMs)}, wasm ${(wasmBytes / 1048576).toFixed(1)} MB`);
  log(`Vue compiler-sfc ${sfc.version}; React 18 and Vue 3 runtimes inlined as ${((reactSource.length + reactDomSource.length) / 1024).toFixed(0)} KB + ${(vueSource.length / 1024).toFixed(0)} KB`);

  for (const fixture of FIXTURES) {
    const start = performance.now();
    let bundle = '';
    try {
      bundle = await compile(fixture.files, fixture.entry);
    } catch (error) {
      failures.push(fixture.name);
      log(`FAIL  ${fixture.name}: build error :: ${String(error.message ?? error).slice(0, 200)}`);
      continue;
    }
    const buildMs = performance.now() - start;
    const shown = await render(fixture, bundle);
    const ok = shown.result?.count === '1' || (fixture.name === 'react' && shown.result?.count === '1');
    if (!ok) failures.push(fixture.name);
    const styled = fixture.name === 'vue' ? `, scoped style color ${shown.result?.color ?? 'n/a'}` : '';
    log(`${ok ? 'PASS' : 'FAIL'}  ${fixture.name}: cold build ${ms(buildMs)}, bundle ${(bundle.length / 1024).toFixed(1)} KB, first render ${ms(shown.elapsed)}, heading "${shown.result?.heading}", count after click "${shown.result?.count}"${styled}${shown.log.filter((line) => line.startsWith('error')).map((line) => ` ERR ${line}`).join('')}`);

    // Edit to render: change the source and measure rebuild plus a fresh render.
    const edited = Object.fromEntries(Object.entries(fixture.files).map(([path, text]) => [path, text.replace(fixture.editFrom, fixture.editTo)]));
    const editStart = performance.now();
    const rebuilt = await compile(edited, fixture.entry);
    const rebuildMs = performance.now() - editStart;
    const again = await render(fixture, rebuilt);
    const expected = fixture.name === 'typescript' || fixture.name === 'react' || fixture.name === 'vue' ? '2' : '1';
    const editOk = again.result?.count === expected;
    if (!editOk) failures.push(`${fixture.name} edit`);
    log(`${editOk ? 'PASS' : 'FAIL'}  ${fixture.name}: edit to rendered ${ms(performance.now() - editStart)} (rebuild ${ms(rebuildMs)}), count after click "${again.result?.count}" expected "${expected}"`);
  }

  // Capability probes. Each is a real build, so "supported" means the build succeeded here.
  const probes: [string, Files, string][] = [
    ['dynamic import of a local module', { 'a.ts': "import('./b').then((m) => console.log(m.value));", 'b.ts': 'export const value = 1;' }, 'a.ts'],
    ['JSON import', { 'a.ts': "import data from './d.json'; console.log(data);", 'd.json': '{"a":1}' }, 'a.ts'],
    ['CSS import', { 'a.ts': "import './s.css';", 's.css': 'body{margin:0}' }, 'a.ts'],
    ['image import', { 'a.ts': "import logo from './l.png'; console.log(logo);", 'l.png': 'x' }, 'a.ts'],
    ['unlisted package (lodash)', { 'a.ts': "import _ from 'lodash'; console.log(_);" }, 'a.ts'],
    ['TypeScript type error', { 'a.ts': "const n: number = 'text'; console.log(n);" }, 'a.ts'],
    ['syntax error', { 'a.ts': 'const = ;' }, 'a.ts'],
    ['decorators', { 'a.ts': 'function d(t: any) { return t; } @d class A {} console.log(A);' }, 'a.ts'],
  ];
  for (const [label, files, entry] of probes) {
    try {
      await compile(files, entry);
      log(`INFO  probe ${label}: build succeeded${label.includes('type error') ? ' (esbuild strips types; no type-check ran)' : ''}`);
    } catch (error) {
      log(`INFO  probe ${label}: ${String(error.errors?.[0]?.text ?? error.message ?? error).slice(0, 120)}`);
    }
  }

  const outside = performance.getEntriesByType('resource').filter((entry) => !entry.name.startsWith(location.origin));
  log(`INFO  heap before ${baseHeap} MB, after ${heap()} MB (Chrome-only measure)`);
  log(`${outside.length ? 'FAIL' : 'PASS'}  offline readiness: ${outside.length ? `${outside.length} cross-origin requests` : 'every resource loaded from this origin'}; full offline reload is checked by scripts/m3-offline.mjs`);
  if (outside.length) failures.push('cross-origin');
  log(`Type check: NOT RUN (esbuild strips types). Browser: ${navigator.userAgent}`);
  document.title = failures.length ? `M3 FAIL ${failures.join(',')}` : 'M3 DONE';
}

main().catch((error) => {
  log(`FAIL  harness error :: ${error?.message ?? error}`);
  document.title = 'M3 FAIL harness';
});
