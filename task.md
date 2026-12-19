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
- [x] PWA workspace shell verified in headless Chrome: standalone manifest targets the studio, the service worker controls the workspace, and an offline reload reopens the saved OPFS revision.
- [x] VFS on OPFS: content-addressed blobs, atomic manifest commit, CAS conflicts, limits, snapshots, crash recovery, tamper detection — `vfs-test.html`
- [x] Tool dispatcher: strict args, one-time approvals bound to args + workspace + revision + expiry
- [x] Single-file agent review and OPFS commit with a mock in Chrome — `agent-workspace.html`, `scripts/headless-agent.mjs`
- [x] Multi-file patch review and atomic OPFS commit with a mock in Chrome — one approval for the ordered patch, with replay, stale-revision, and failed-commit coverage
- [x] ZIP import/export: atomic, 25 hostile-archive cases rejected, SHA-256 manifest
- [x] Production workspace file viewer and ZIP download, verification, file and exclusion preview, and isolated restore in Chrome — `agent-workspace.html`, `docs/OPFS-GUIDE.md`
- [x] File-name filtering and archive path filtering in Chrome, with full export and restore under active filters
- [x] ZIP preview sorts by path or byte size in either direction while preserving the verified restore plan
- [x] Workspace text files unlock for local editing and save with revision and hash checks. Chrome verifies durable saves, cancelled drafts, edit conflicts, and UTF-8 BOM and newline preservation.
- [x] Ctrl+S and Command+S save from the focused, unlocked editor through the shared save action. Chrome verifies writes and stale-draft handling with keyboard input.
- [x] File editor line numbers follow scrolling. Live WASM draft diff updates against the opened revision without writing the file.
- [x] Go to an exact line in the file viewer or editor. Draft and agent diffs color added and removed lines while retaining their markers.
- [x] Full-window desktop workspace with Explorer, Editor, and Agent. Compact layouts switch panels and open Editor for review. The status bar shows the selected workspace revision and network state.
- [x] Expandable folder tree in the workspace. Chrome verifies nested navigation, temporary expansion when filtering, and retained folder state after refreshing the file list.
- [x] Agent side panel composer streams a run from a typed request. Chrome verifies keyboard submission, network retry, offline OpenAI gating, and the existing review and approval flow.
- [x] Local saves work offline. A stale save retains the draft, with a copy action and a keyboard-copy fallback tested in Chrome.
- [x] Syntax highlighting in viewing and editing for common web files. Chrome verifies live highlighting and escaped source text.
- [x] Ask and Plan expose read-only tools. Code requires approval to write. The Chrome mock deliberately attempts a write in both read-only modes.
- [x] Named OPFS checkpoints and one automatic undo point. Chrome verifies restore as a new revision, cross-tab refusal of stale confirmation, and persistence across reload.
- [x] Two real tabs on one workspace: 200/200 commits with Web Locks (52 lost without) — `multitab.html`
- [x] VFS test suite 132/132 across memory, OPFS, and IndexedDB, including read-only dispatch, durable undo, atomic patch approval, ZIP round trips, and restore preview metadata
- [x] Browser-compatibility research and UI/UX traceability written to `docs/ARCHITECTURE.md` sections 9-10

## Next (recommended order)
- [ ] Safari compatibility: probe `createWritable`, fall back (Worker `createSyncAccessHandle` or IndexedDB store); startup test for `deflate-raw`; call `persist()`; quota thresholds
- [ ] Verify the remaining providers in S1 and the OPFS agent workspace
- [ ] Verify standalone PWA installation and launch on desktop and mobile
- [ ] Complete editor integration (UI/UX V1.0)

## Web Development Studio proposal

The [design and acceptance examples](docs/WEB-DEVELOPMENT-STUDIO.md#7-delivery-and-acceptance) describe a proposed sequence. These milestones do not change the verified phase estimates. Start with M1 and the S6 isolation tests before enabling project scripts.

- [x] **M1 · P0** Render saved and ZIP-restored HTML, local CSS and raster images. Chrome verifies offline reopen, viewport widths, Stop, revision readback, draft isolation and external request denial.
- [x] **M2 · P0** Opt-in sandboxed scripts, verified in headless Chrome only. The S6 suite passes 36/36 (`npm run test:s6`). The Studio page carries `frame-src about:`; without it self-navigation, meta refresh and link clicks reached the canary. A runtime probe gates the "Run scripts" toggle. Chrome verifies a local counter, denied parent and storage access, blocked fetch, a failing script reported with the saved revision, and that Stop and Off restore the inert frame. Not done: Firefox, event-handler attributes, module imports. Other browsers stay inert until tested.
- [x] **M3 · P0 discovery** Verified in headless Chrome only. `m3-eval.html` and the Studio preview compile TypeScript, JSX/TSX, Vue SFC and module scripts in the browser (esbuild-wasm plus the Vue compiler, loaded lazily). Fixtures render and respond to clicks. Edit to render takes 320 to 460 ms, rebuild 30 to 145 ms, cold build 70 to 255 ms after a 0.15 to 0.9 s initialize. Offline reload passes (`scripts/m3-offline.mjs`). Cost: the esbuild wasm is 13.9 MB and is in the service-worker precache, so every install downloads it. Not supported: type checking, packages other than react, react-dom and vue (reported as missing), event-handler attributes, Firefox and Safari.
- [ ] **M4 · P1** PARTIAL. Pick mode (Chrome-verified) marks each element of the saved HTML page with its line and column, reports the pick through the bounded bridge, flags styling shared by several elements, and opens the editor at that line without running project scripts. Not done: elements rendered by React or Vue, shared CSS rule detection, scoped AI edit with before/after review, rejection and stale approval with the Pomelo example. A stale pick is refused when the saved revision changes, but that path has no browser test yet.
- [ ] **M5 · P1** Evaluate authorized repository import and remote Git operations. Verify separate commit and push actions and recovery from a failed push.
- [ ] **M6 · P1** Evaluate an optional browser runtime, virtual terminal and hot reload. Verify dependency permissions, cancellation and actual test results.
- [ ] **M7 · P2** Compare responsive layouts with opt-in local captures. Record the renderer, viewport and revision for each result.
- [ ] **M8 · Separate decision** Review remote development and authorized site inspection boundaries before adding integrations.

## Own engine and agent harness proposal

Owner direction 2026-12-19: we can always build our own engine in Rust WASM. [docs/HARNESS-REFERENCE-PLAN.md](docs/HARNESS-REFERENCE-PLAN.md) proposes the engine (a deterministic core with no I/O), the ideas borrowed from DeepSeek Harness as a design reference only, and phases A to G with acceptance examples. Status: PROPOSED, nothing built. It needs a PRD 5.1 amendment before it is adopted.

- [ ] Amend PRD 5.1 to record the own-engine direction
- [ ] E3 patch parse and validate in `studio-core`
- [x] Phase A session event log (engine E1 plus IndexedDB host): built 2026-12-19, deviations listed in docs/HARNESS-REFERENCE-PLAN.md
- [x] Phase B tool pipeline hardening (result bound and spill, offset reads, parallel reads, queued WASM calls): built 2026-12-19, deviations in docs/HARNESS-REFERENCE-PLAN.md
- [x] Phase C context management (token meter, pruning, compaction, overflow retry, context indicator): built 2026-12-19, deviations in docs/HARNESS-REFERENCE-PLAN.md
- [x] Phase D failure codes and retry policy (mapper, retry decision, idle watchdog, Stop cancels waits): built 2026-12-19, deviations in docs/HARNESS-REFERENCE-PLAN.md
- [x] Phase E agent features (prompt sections, todo_write, plan review, ask_user_question): built 2026-12-19, deviations in docs/HARNESS-REFERENCE-PLAN.md
- [x] Anthropic and OpenRouter in the agent workspace Settings (fake-key request checks only; real-key runs pending)
- [x] Agent workspace composer (2026-12-19): model button with provider limits, missing-key notice, status line above the prompt, Enter to send, 44 px controls; searchable model box that keeps typed names; OpenRouter provider limits (`provider.only`)
- [x] Phase F minimal: native replay of recorded sessions (`crates/studio-core/tests/replay.rs`, two recordings); the browser replay of the same files is still open
- [ ] Real-key runs of OpenAI, Anthropic and OpenRouter (tool calling, `/models/user` and `/endpoints` response shapes, CORS) are still unverified
- [ ] Export the session log so recordings can come from real runs
- [ ] Phase F browser replay; E5 search index and E8 compiler independently

## Later
- [ ] Local Git, code-execution sandbox decision
- [ ] Export secret-scan test, recovery dialog and session journal
- [ ] Split crates per PRD, rebuild app in React + TypeScript
- [ ] Test on real Safari/iPhone and Firefox

## Known risks
- Safari below 26 has no `createWritable`: current `OpfsStore` writes would fail there
- iOS may evict storage after 7 days of non-use; local storage is not a backup
- Direct long-lived keys in the browser carry XSS/extension risk; private pilot first
- KB items for PRD V1.0 and V1.1 both exist; V1.1 governs
