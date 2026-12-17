# Task Tracker — PWA-BYOK-Coding-Studio

Governing spec: PRD V1.1 (Browser-First, Serverless, Rust WASM, pi-ai). Architecture and evidence: `docs/ARCHITECTURE.md`.
Last updated: 2026-12-17. Status words: DONE = verified by a run; PARTIAL; TODO.

## Progress (verified, not estimated from effort)
Phase 0 about 42%, Phase 1 about 40%. All evidence below is headless Chrome only.

## Done
- [x] Provider text streaming from the browser via pi-ai: OpenAI, OpenRouter, Google, Anthropic, self-hosted OpenAI-compatible (owner-run, text only)
- [x] Scripted mock tool loop in Chrome (9/9) — `s1.html`
- [x] OpenAI in the production build on Chrome: live model list, streamed text, S1 read and blocked delete (8/8) with `gpt-4.1-mini`
- [x] OpenAI in the production workspace demo on Chrome: two-file diff, explicit approval, one OPFS revision, and both files read back after reopening
- [x] Rust WASM in a Web Worker: grep + line diff, JS parity, benchmarks (hash stays in JS) — `wasm.html`, `bench.html`
- [x] PWA shell verified in headless Chrome: standalone manifest, icons, active service worker, offline navigation and normal reload
- [x] VFS on OPFS: content-addressed blobs, atomic manifest commit, CAS conflicts, limits, snapshots, crash recovery, tamper detection — `vfs-test.html`
- [x] Tool dispatcher: strict args, one-time approvals bound to args + workspace + revision + expiry
- [x] Single-file agent review and OPFS commit with a mock in Chrome — `agent-workspace.html`, `scripts/headless-agent.mjs`
- [x] Multi-file patch review and atomic OPFS commit with a mock in Chrome — one approval for the ordered patch, with replay, stale-revision, and failed-commit coverage
- [x] ZIP import/export: atomic, 25 hostile-archive cases rejected, SHA-256 manifest
- [x] Production workspace file viewer and ZIP download, verification, file and exclusion preview, and isolated restore in Chrome — `agent-workspace.html`, `docs/OPFS-GUIDE.md`
- [x] File-name filtering and archive path filtering in Chrome, with full export and restore under active filters
- [x] Two real tabs on one workspace: 200/200 commits with Web Locks (52 lost without) — `multitab.html`
- [x] VFS test suite 88/88 across memory and real OPFS, including scoped tool paths, cancelled commits, atomic patch approval, ZIP round trips, and restore preview metadata
- [x] Browser-compatibility research and UI/UX traceability written to `docs/ARCHITECTURE.md` sections 9-10

## Next (recommended order)
- [ ] Safari compatibility: probe `createWritable`, fall back (Worker `createSyncAccessHandle` or IndexedDB store); startup test for `deflate-raw`; call `persist()`; quota thresholds
- [ ] Verify the remaining providers in S1 and the OPFS agent workspace
- [ ] Verify standalone PWA installation and launch on desktop and mobile
- [ ] First UI: responsive shell + design tokens (UI/UX V1.0), then file tree and editor

## Later
- [ ] Preview isolation (S6), local Git, code-execution sandbox decision, Read-only agent mode
- [ ] Export secret-scan test, recovery dialog and session journal
- [ ] Split crates per PRD, rebuild app in React + TypeScript
- [ ] Test on real Safari/iPhone and Firefox

## Known risks
- Safari below 26 has no `createWritable`: current `OpfsStore` writes would fail there
- iOS may evict storage after 7 days of non-use; local storage is not a backup
- Direct long-lived keys in the browser carry XSS/extension risk; private pilot first
- KB items for PRD V1.0 and V1.1 both exist; V1.1 governs
