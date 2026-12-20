// Start a local Vite dev server, run one browser test page in headless Chrome, then stop the server.
// Usage: node scripts/run-test-page.mjs <page.html> [timeoutMs]
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startViteServer } from './vite-server.mjs';

const page = process.argv[2];
const timeoutMs = process.argv[3] ?? '120000';
if (!page) {
  console.error('Usage: node scripts/run-test-page.mjs <page.html> [timeoutMs]');
  process.exit(2);
}
const port = 4173;
const runner = fileURLToPath(new URL('./headless-run.mjs', import.meta.url));
let server;
try {
  server = await startViteServer({ port });
  const run = spawn(process.execPath, [runner, `http://127.0.0.1:${port}/${page}`, timeoutMs], { stdio: 'inherit' });
  const code = await new Promise((resolve, reject) => {
    run.once('error', reject);
    run.once('exit', (value, signal) => resolve(value ?? (signal ? 1 : 0)));
  });
  process.exitCode = code;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await server?.stop();
}
