// Starts the canary and a Vite dev server, waits for both, runs the S6 page in headless Chrome, then cleans up.
// Usage: node scripts/s6-run.mjs
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { waitForHttp } from './vite-server.mjs';
import { startViteServer } from './vite-server.mjs';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const canaryPort = Number(process.env.S6_CANARY_PORT || 4399);
const serverPort = Number(process.env.S6_TEST_PORT || 4174);
const canary = spawn(process.execPath, [here('s6-canary.mjs')], { stdio: 'inherit' });
const canaryExit = new Promise((resolve) => canary.once('exit', resolve));
const canaryError = new Promise((resolve) => canary.once('error', resolve));
let server;
let code = 1;
try {
  await Promise.race([
    waitForHttp(`http://127.0.0.1:${canaryPort}/count`, 10_000),
    canaryError.then((error) => { throw new Error(`S6 canary failed to start: ${error instanceof Error ? error.message : error}`); }),
  ]);
  server = await startViteServer({ port: serverPort });
  const run = spawn(process.execPath, [
    here('headless-run.mjs'), `http://127.0.0.1:${server.port}/s6-isolation.html`, '90000',
  ], { stdio: 'inherit' });
  code = await new Promise((resolve, reject) => {
    run.once('error', reject);
    run.once('exit', (value, signal) => resolve(value ?? (signal ? 1 : 0)));
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  code = 1;
} finally {
  await server?.stop();
  if (canary.exitCode === null) {
    canary.kill();
    await Promise.race([canaryExit, sleep(1500)]);
    if (canary.exitCode === null) canary.kill('SIGKILL');
  }
}
process.exit(code);
