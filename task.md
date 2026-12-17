# Task Tracker — PWA-BYOK-Coding-Studio

Governing spec: PRD V1.1 (Browser-First, Serverless, Rust WASM, pi-ai). Architecture and evidence: `docs/ARCHITECTURE.md`.
Last updated: 2026-12-17. Status words: DONE = verified by a run; PARTIAL; TODO.

## Progress (verified, not estimated from effort)
Phase 0 about 42%, Phase 1 about 40%. All evidence below is headless Chrome only.

## Done
- [x] Provider text streaming from the browser via pi-ai: OpenAI, OpenRouter, Google, Anthropic, self-hosted OpenAI-compatible (owner-run, text only)
- [x] pi-agent-core tool loop in a real browser (mock server only, 9/9) — `s1.html`
- [x] Rust WASM in a Web Worker: grep + line diff, JS parity, benchmarks (hash stays in JS) — `wasm.html`, `bench.html`
- [x] PWA shell built: manifest, icons, precache service worker (install/offline NOT verified)
- [x] VFS on OPFS: content-addressed blobs, atomic manifest commit, CAS conflicts, limits, snapshots, crash recovery, tamper detection — `vfs-test.html`
- [x] Tool dispatcher: strict args, one-time approvals bound to args + workspace + revision + expiry
- [x] ZIP import/export: atomic, 25 hostile-archive cases rejected, SHA-256 manifest
- [x] Two real tabs on one workspace: 200/200 commits with Web Locks (52 lost without) — `multitab.html`
- [x] Test suite 74/74 on memory store and real OPFS, mutation-checked
- [x] Browser-compatibility research and UI/UX traceability written to `docs/ARCHITECTURE.md` sections 9-10

## Next (recommended order)
- [ ] Safari compatibility: probe `createWritable`, fall back (Worker `createSyncAccessHandle` or IndexedDB store); startup test for `deflate-raw`; call `persist()`; quota thresholds
- [ ] Connect dispatcher to the agent loop with a mock: propose -> approve -> write -> diff (add batch/multi-file approval)
- [ ] Real-provider tool calling: run `s1.html` with a key (needs the owner's key)
- [ ] Verify PWA install and offline in a real browser
- [ ] First UI: responsive shell + design tokens (UI/UX V1.0), then file tree and editor

## Later
- [ ] Preview isolation (S6), local Git, code-execution sandbox decision, Read-only agent mode
- [ ] Export secret-scan test, per-entry import preview, recovery dialog and session journal
- [ ] Split crates per PRD, rebuild app in React + TypeScript
- [ ] Test on real Safari/iPhone and Firefox

## Known risks
- Safari below 26 has no `createWritable`: current `OpfsStore` writes would fail there
- iOS may evict storage after 7 days of non-use; local storage is not a backup
- Direct long-lived keys in the browser carry XSS/extension risk; private pilot first
- KB items for PRD V1.0 and V1.1 both exist; V1.1 governs
