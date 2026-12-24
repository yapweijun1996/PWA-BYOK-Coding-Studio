import { defineConfig } from 'vite';
import { execFileSync } from 'node:child_process';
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

// package.json is the single source of the app version; the build id is the short git commit.
// PWA_TEST_VERSION lets the update test produce two different versions without editing package.json.
function appInfo() {
  const version = process.env.PWA_TEST_VERSION || JSON.parse(readFileSync('package.json', 'utf8')).version;
  let commit = process.env.GITHUB_SHA;
  if (!commit) {
    try {
      commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {}
  }
  return { version, build: commit ? commit.slice(0, 7) : 'dev' };
}

// Writes dist/sw.js from sw.template.js with the list of built files to precache.
function pwaServiceWorker(info) {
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
      const template = readFileSync('sw.template.js', 'utf8');
      // The cache name covers the worker itself, so a worker-only change never reuses the live version's cache.
      const hash = createHash('sha256').update(template).update(info.version).update(info.build);
      for (const f of files.sort()) hash.update(f).update(readFileSync(join(outDir, f)));
      const list = ['./', ...files.map((f) => './' + f)];
      const sw = template
        .replace('__CACHE_HASH__', hash.digest('hex').slice(0, 10))
        .replace("'__APP_VERSION__'", JSON.stringify(info.version))
        .replace("'__BUILD_ID__'", JSON.stringify(info.build))
        .replace('__PRECACHE__', JSON.stringify(list));
      writeFileSync(join(outDir, 'sw.js'), sw);
      console.log(`sw.js written, precaching ${list.length} entries`);
    },
  };
}

export default defineConfig(({ mode }) => {
  const testBuild = mode === 'test';
  const info = appInfo();
  return {
    base: './',
    define: { __APP_VERSION__: JSON.stringify(info.version), __BUILD_ID__: JSON.stringify(info.build) },
    plugins: [pwaServiceWorker(info)],
    build: {
      rollupOptions: {
        input: testBuild ? TEST_INPUTS : PRODUCT_INPUTS,
      },
    },
  };
});
