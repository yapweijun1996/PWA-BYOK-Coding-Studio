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

// Writes dist/sw.js from sw.template.js with the list of built files to precache.
function pwaServiceWorker() {
  let outDir = 'dist';
  return {
    name: 'pwa-service-worker',
    apply: 'build',
    configResolved(c) { outDir = c.build.outDir; },
    closeBundle() {
      const files = walk(outDir).map((p) => relative(outDir, p).replaceAll(sep, '/')).filter((f) => f !== 'sw.js');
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

export default defineConfig({
  base: './',
  plugins: [pwaServiceWorker()],
  build: {
    rollupOptions: {
      input: {
        main: 'index.html', s1: 's1.html', agentWorkspace: 'agent-workspace.html',
        wasm: 'wasm.html', bench: 'bench.html', vfsTest: 'vfs-test.html', multitab: 'multitab.html', s6: 's6-isolation.html', m3: 'm3-eval.html',
        session: 'session-test.html', tools: 'tools-test.html',
      },
    },
  },
});
