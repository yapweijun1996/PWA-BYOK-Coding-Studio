// Starts the canary and the production preview server, runs the S6 page in headless Chrome, then cleans up.
// Usage: node scripts/s6-run.mjs   (run `npm run build` first)
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const canary = spawn(process.execPath, [here('s6-canary.mjs')], { stdio: 'inherit' });
const preview = spawn(process.execPath, [here('../node_modules/vite/bin/vite.js'), 'preview', '--host', '127.0.0.1', '--port', '4174', '--strictPort'], { stdio: 'ignore' });
await sleep(2500);
const run = spawn(process.execPath, [here('headless-run.mjs'), 'http://127.0.0.1:4174/s6-isolation.html', '90000'], { stdio: 'inherit' });
const code = await new Promise((resolve) => run.on('exit', resolve));
canary.kill();
preview.kill();
process.exit(code ?? 1);
