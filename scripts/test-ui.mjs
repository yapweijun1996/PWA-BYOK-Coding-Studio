import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { startViteServer } from './vite-server.mjs';

const profile = process.argv.includes('--profile');
const server = await startViteServer({ port: 4178, preview: profile });
try {
  for (const mode of profile ? ['--profile'] : ['--providers', '--preview']) {
    const runner = fileURLToPath(new URL('headless-agent.mjs', import.meta.url));
    const child = spawn(process.execPath, [runner, mode, `http://127.0.0.1:${server.port}/agent-workspace.html`], { stdio: 'inherit' });
    const [code, signal] = await once(child, 'exit');
    if (code !== 0) throw new Error(`${mode} failed: ${signal ?? code}`);
  }
} finally {
  await server.stop();
}
