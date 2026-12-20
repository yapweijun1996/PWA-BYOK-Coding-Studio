// Start a bounded Vite dev/preview server and expose readiness + cleanup for the test scripts.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const viteBin = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitForHttp(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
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

export async function startViteServer({ port, preview = false }) {
  const args = preview
    ? [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort']
    : [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--bypass-lock'];
  const proc = spawn(process.execPath, args, { stdio: 'ignore' });
  let exited = false;
  proc.once('exit', () => { exited = true; });
  proc.once('error', () => { exited = true; });
  const stop = async () => {
    if (exited || proc.exitCode !== null) return;
    proc.kill();
    await Promise.race([new Promise((resolve) => proc.once('exit', resolve)), sleep(1500)]);
    if (proc.exitCode === null) proc.kill('SIGKILL');
  };
  try {
    await waitForHttp(`http://127.0.0.1:${port}/`, 20_000);
    if (exited) throw new Error(`Vite server exited before listening on ${port}`);
    return { port, stop };
  } catch (error) {
    await stop();
    throw new Error(`Could not start Vite ${preview ? 'preview' : 'dev'} server on ${port}: ${error instanceof Error ? error.message : error}`);
  }
}
