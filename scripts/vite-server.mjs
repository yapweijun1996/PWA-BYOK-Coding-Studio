// Start a bounded Vite dev/preview server and expose readiness + cleanup for the test scripts.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const viteBin = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A ready server answers at once, so a long limit only costs time when the machine is slow or the server is broken.
const READY_MS = 60_000;

/** `alive` is asked before every try, so a server that has exited fails at once instead of after the timeout. */
export async function waitForHttp(url, timeoutMs = 15_000, alive = () => true) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (!alive()) throw new Error('the server exited before it answered');
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.status < 500) return response;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${url}: ${lastError instanceof Error ? lastError.message : lastError}`);
}

/** Listens on `port` for a moment (0 means any free port). Returns the port, or undefined when it is taken. */
function claimPort(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(undefined));
    probe.listen(port, '127.0.0.1', () => {
      const claimed = probe.address().port;
      probe.close(() => resolve(claimed));
    });
  });
}

/**
 * Starts Vite on `port`, or on a free port when another program holds it: use the returned `port`, not the one asked for.
 * Another server answering on the port is never taken for ours.
 */
export async function startViteServer({ port: wanted, preview = false }) {
  let port = await claimPort(wanted);
  if (port === undefined) {
    port = await claimPort(0);
    if (port === undefined) throw new Error('Could not find a free port for the Vite server');
    console.log(`port ${wanted} is in use by another program; using ${port}`);
  }
  const args = preview
    ? [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort']
    : [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--bypass-lock'];
  const proc = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let exited = false;
  let output = ''; // the end of what Vite printed, for the error message
  for (const stream of [proc.stdout, proc.stderr]) {
    stream.on('data', (chunk) => { output = (output + chunk).slice(-2000); });
  }
  proc.once('exit', () => { exited = true; });
  proc.once('error', () => { exited = true; });
  const stop = async () => {
    if (exited || proc.exitCode !== null) return;
    proc.kill();
    await Promise.race([new Promise((resolve) => proc.once('exit', resolve)), sleep(1500)]);
    if (proc.exitCode === null) proc.kill('SIGKILL');
  };
  try {
    await waitForHttp(`http://127.0.0.1:${port}/`, READY_MS, () => !exited);
    // The port was free a moment ago, but only our own process staying alive proves the answer came from it.
    if (exited) throw new Error('the server exited before it answered');
    return { port, stop };
  } catch (error) {
    await stop();
    const said = output.trim();
    throw new Error(`Could not start Vite ${preview ? 'preview' : 'dev'} server on ${port}: ${error instanceof Error ? error.message : error}${said ? `\n--- Vite output:\n${said}` : ''}`);
  }
}
