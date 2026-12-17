// One tab of the multi-tab test. Roles: A and B write concurrently; verify checks the result; cleanup deletes it.
// URL: multitab.html?role=A&ws=<dir>&n=40&start=<epoch ms>[&nolock=1]
import { OpfsStore } from './vfs/store';
import { Workspace } from './vfs/workspace';

const q = new URLSearchParams(location.search);
const role = q.get('role') ?? '?';
const dir = 'mt-' + (q.get('ws') ?? 'default');
const n = Number(q.get('n') ?? 40);
const start = Number(q.get('start') ?? 0);
const hot = q.get('hot') === '1'; // no pauses between writes: maximum contention
const enc = new TextEncoder();
const out = (obj: unknown, title: string) => {
  document.getElementById('result')!.textContent = JSON.stringify(obj, null, 2);
  document.title = title;
};

// Negative control: pretend the browser has no Web Locks, so cross-tab exclusion is gone.
if (q.get('nolock') === '1') Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });

async function writer() {
  const store = await OpfsStore.open(dir);
  const ws = await Workspace.open(store, { workspaceId: 'mt' });
  while (Date.now() < start) await new Promise((r) => setTimeout(r, 1));
  const errors: string[] = [];
  let ok = 0;
  for (let i = 0; i < n; i++) {
    try {
      await ws.writeFile(`${role}/f${i}.txt`, enc.encode(`${role}:${i}`));
      ok++;
      if (!hot && role === 'B' && i % 10 === 9) await ws.snapshot('B-' + i); // extra contention on the same lock
    } catch (e) {
      errors.push(`${i}: ${(e as Error).message}`);
    }
    if (!hot) await new Promise((r) => setTimeout(r, Math.random() * 4));
  }
  out({ role, locksAvailable: typeof navigator.locks !== 'undefined', committed: ok, errors: errors.slice(0, 3), errorCount: errors.length }, `MT DONE ${role}`);
}

async function verify() {
  const store = await OpfsStore.open(dir);
  const ws = await Workspace.open(store, { workspaceId: 'mt' });
  const problems: string[] = [];
  const expectedFiles = 2 * n;
  if (ws.revision < expectedFiles) problems.push(`revision ${ws.revision} < ${expectedFiles} (lost commits)`);
  if (ws.allPaths().length !== expectedFiles) problems.push(`${ws.allPaths().length} files, expected ${expectedFiles} (lost updates)`);
  for (const r of ['A', 'B']) {
    for (let i = 0; i < n; i++) {
      try {
        const t = (await ws.readText(`${r}/f${i}.txt`)).text;
        if (t !== `${r}:${i}`) problems.push(`${r}/f${i}.txt has wrong content`);
      } catch (e) {
        problems.push(`${r}/f${i}.txt: ${(e as Error).message}`);
      }
    }
  }
  if (ws.missingBlobs.length) problems.push(`${ws.missingBlobs.length} manifest entries have no blob (corruption)`);
  const snaps = await ws.listSnapshots();
  out({ revision: ws.revision, files: ws.allPaths().length, snapshots: snaps.length, recoveredOrphans: ws.recoveredOrphans, problems: problems.slice(0, 12), problemCount: problems.length }, problems.length ? 'MT FAIL' : 'MT PASS');
}

async function cleanup() {
  const store = await OpfsStore.open(dir);
  await store.destroy();
  out({ cleaned: dir }, 'MT CLEANED');
}

(async () => {
  try {
    if (role === 'verify') await verify();
    else if (role === 'cleanup') await cleanup();
    else await writer();
  } catch (e) {
    out({ error: String((e as Error).stack ?? e) }, 'MT EXCEPTION');
  }
})();
