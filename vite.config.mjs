import { defineConfig } from 'vite';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

function walk(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

// Product build entries. Test and demo pages are not part of the shipped application.
const PRODUCT_INPUTS = {
  main: 'index.html',
  agentWorkspace: 'agent-workspace.html',
};
// Test pages stay available in dev (Vite serves them from the repository root) and in `vite build --mode test`.
const TEST_PAGES = [
  's1.html', 'wasm.html', 'bench.html', 'vfs-test.html', 'multitab.html',
  's6-isolation.html', 'm3-eval.html', 'session-test.html', 'tools-test.html', 'replay-test.html',
];
const TEST_INPUTS = {
  ...PRODUCT_INPUTS,
  ...Object.fromEntries(TEST_PAGES.map((page) => [page.replace(/[^a-z0-9]/gi, '_'), page])),
};
const TEST_PAGE_SET = new Set(TEST_PAGES);

// Writes dist/sw.js from sw.template.js with the list of built files to precache.
function pwaServiceWorker() {
  let outDir = 'dist';
  let testBuild = false;
  return {
    name: 'pwa-service-worker',
    apply: 'build',
    configResolved(c) {
      outDir = c.build.outDir;
      testBuild = c.mode === 'test';
    },
    writeBundle() {
      const files = walk(outDir).map((p) => relative(outDir, p).replaceAll(sep, '/'))
        // The project compiler wasm is large and only used by the preview; cache it on first use instead of install.
        .filter((f) => f !== 'sw.js' && !/^assets\/esbuild-.*\.wasm$/.test(f) && (testBuild || !TEST_PAGE_SET.has(f)));
      const hash = createHash('sha256');
      for (const f of files.sort()) hash.update(f).update(readFileSync(join(outDir, f)));
      const list = ['./', ...files.map((f) => './' + f)];
      const sw = readFileSync('sw.template.js', 'utf8')
        .replace('__VERSION__', hash.digest('hex').slice(0, 10))
        .replace('__PRECACHE__', JSON.stringify(list));
      writeFileSync(join(outDir, 'sw.js'), sw);
      console.log(`sw.js written, precaching ${list.length} entries`);
    },
  };
}

export default defineConfig(({ mode }) => {
  const testBuild = mode === 'test';
  return {
    base: './',
    plugins: [pwaServiceWorker()],
    build: {
      rollupOptions: {
        input: testBuild ? TEST_INPUTS : PRODUCT_INPUTS,
      },
    },
  };
});
