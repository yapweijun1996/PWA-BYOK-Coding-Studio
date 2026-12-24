import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// The scripted model server is for tests only: the shipped files must not know about it.
const dist = process.argv[2] ?? 'dist';
for (const file of readdirSync(dist, { recursive: true })) {
  const path = join(dist, file);
  if (statSync(path).isDirectory()) continue;
  const bytes = readFileSync(path);
  for (const text of ['127.0.0.1:1234', 'Local mock', 'mock-model', 'mockWindow']) {
    if (bytes.includes(text)) throw new Error(`${path} contains "${text}"`);
  }
}

const sw = readFileSync(join(dist, 'sw.js'), 'utf8');
const list = JSON.parse(sw.match(/^const PRECACHE = (.*);$/m)?.[1] ?? 'null');
if (!Array.isArray(list) || !list.includes('./agent-workspace.html')) throw new Error('Missing workspace precache');
const size = (file) => statSync(join(dist, file)).size;
function check(label, bytes, limit) {
  console.log(`${label}: ${bytes} / ${limit} bytes`);
  if (!bytes || bytes > limit) throw new Error(`${label} missing or over budget`);
}
const assets = readdirSync(join(dist, 'assets')).map(name => `./assets/${name}`);
const compiler = assets.filter(path => /\/esbuild-.*\.wasm$/.test(path));
if (compiler.some(file => list.includes(file))) throw new Error('Preview compiler must remain lazy');
const total = files => files.reduce((sum, file) => sum + size(file), 0);
check('Precached files excluding root alias', total(list.filter(file => file !== './')), 5_000_000);
check('Precached studio engine', total(list.filter(file => /\/studio_core_bg-.*\.wasm$/.test(file))), 1_300_000);
check('Lazy compiler', total(compiler), 15_000_000);
check('Vue compiler', total(assets.filter(file => /\/compiler-sfc.*\.js$/.test(file))), 900_000);
