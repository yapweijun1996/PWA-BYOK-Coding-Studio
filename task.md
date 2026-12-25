# Task Tracker — PWA-BYOK-Coding-Studio

Governing spec: PRD V1.1 (Browser-First, Serverless, Rust WASM, pi-ai). Architecture and evidence: `docs/ARCHITECTURE.md`.
Last updated: 2026-12-20. Status words: DONE = verified by a run; PARTIAL; TODO.

## Progress (verified, not estimated from effort)
Phase 0 about 42%, Phase 1 about 40% (historical estimates). 2026-12-20: review blockers, Next list, Web Development Studio M1-M8, Cargo crate split, React+TSX workspace shell, E3/E5/E8 independent engine work, browser engine replay and session export are verified. Evidence now covers headless Chrome, real Safari 27.2, Firefox 159, WebKit iPhone 15 profile, native workspace tests and WASM Node API. The remaining blockers are real provider keys (none present) and real iPhone hardware/Simulator (not available here).

## Review blockers (2026-12-19)

Static review found defects that block trusting saved keys or a sole-copy workspace. Fix these before continuing the Next list.

- [x] VFS: stale in-memory blob cache can publish a manifest referencing a deleted blob after another tab's recovery or GC (`src/vfs/workspace.ts`). Add multi-tab delete/reopen/re-add test. Verified through the VFS suite.
- [x] Session: second compaction inserts a summary with a newer seq and corrupts `msg_seqs`; session becomes invalid (`crates/studio-core/src/context.rs`, `session.rs`). Add two-compaction test.
- [x] Production root page: remove or fix DOM XSS in the legacy P0 page and add a main-app CSP (`index.html`, `src/main.js`).
- [x] Production build/precache: exclude test pages, especially `tools-test.html`, which deletes `studio-keys` and production localStorage on load (`vite.config.mjs`, `sw.template.js`). Isolate test storage names.
- [x] ZIP: reject fake EOCD records in archive comments; validate reserved manifest path and snapshot/undo record shapes (`src/vfs/zip.ts`, `src/vfs/workspace.ts`).
- [x] Context: preserve non-leading system/mode messages during compaction; ignore stale usage anchors after pruning (`crates/studio-core/src/context.rs`).
- [x] KeyStore: serialize wrapping-key creation and save/forget mutations; handle IndexedDB transaction abort; test concurrent tabs and immediate remove (`src/llm/key-store.ts`).
- [x] Preview: detach the current executable iframe immediately when scripts are disabled or rebuilt; strengthen the isolation probe (`src/tools/workspace-preview.ts`, `src/tools/preview-bridge.ts`).
- [x] Privacy: apply OpenRouter `provider.only` to summary requests; broaden protected-path filtering and redact all saved keys (`src/session/context.ts`, `src/agent-workspace.ts`).
- [x] Safari: route workspace open/restore through the fallback store and list IDB workspaces (`src/vfs/store.ts`, `src/agent-workspace.ts`, `src/workspace-files.ts`).
- [x] Session/UI: use the new session id from `newSession`, release stale locks, guard Stop during preflight, fix filtered preview source jumps and stale model/routing requests (`src/session/`, `src/agent-workspace.ts`, `src/workspace-files.ts`).
- [x] Test reliability: include `src/session`, `src/llm`, `src/agent`, `src/ui` and tests in typecheck; make headless runners fail on missing pages/timeouts and remove fixed sleeps (`tsconfig.json`, `scripts/`).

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
- [x] Safari compatibility: probe `createWritable`, fall back (Worker `createSyncAccessHandle` or IndexedDB store); startup test for `deflate-raw`; call `persist()`; quota thresholds. Real Safari 27.2 passes tools 34/34, session 26/26, VFS 162/162, replay 3/3 and preview sample; real Firefox 159 passes the same suites (bounded `persist()` fixes a Firefox hang).
- [x] Verify the remaining providers in S1 and the OPFS agent workspace (fake-key request checks and OPFS workspace tests; live keys remain unverified below)
- [x] Verify standalone PWA installation and launch on desktop and mobile (headless Chrome: zero installability errors, offline reload, mobile viewport launch; real-device install remains in Later)
- [x] Complete editor integration (UI/UX V1.0)

## Web Development Studio proposal

The [design and acceptance examples](docs/WEB-DEVELOPMENT-STUDIO.md#7-delivery-and-acceptance) describe a proposed sequence. These milestones do not change the verified phase estimates. Start with M1 and the S6 isolation tests before enabling project scripts.

- [x] **M1 · P0** Render saved and ZIP-restored HTML, local CSS and raster images. Chrome verifies offline reopen, viewport widths, Stop, revision readback, draft isolation and external request denial.
- [x] **M2 · P0** Opt-in sandboxed scripts, verified in headless Chrome only. The S6 suite passes 37/37 (`npm run test:s6`, part of `npm run verify` since 2026-12-25, also green on the Linux CI runner). The frame's bootstrap removes the WebRTC constructors, because no CSP directive stopped a sandboxed script from sending STUN packets in Chrome 159. The Studio page carries `frame-src about:`; without it self-navigation, meta refresh and link clicks reached the canary. A runtime probe gates the "Run scripts" toggle. Chrome verifies a local counter, denied parent and storage access, blocked fetch, a failing script reported with the saved revision, and that Stop and Off restore the inert frame. Not done: Firefox, event-handler attributes, module imports. Other browsers stay inert until tested.
- [x] **M3 · P0 discovery** Verified in headless Chrome only. `m3-eval.html` and the Studio preview compile TypeScript, JSX/TSX, Vue SFC and module scripts in the browser (esbuild-wasm plus the Vue compiler, loaded lazily). Fixtures render and respond to clicks. Edit to render 285-342 ms in the latest run, rebuild 25-58 ms. The 13.9 MB esbuild wasm is no longer precached; the service worker caches it on first preview use and offline reload passes (`scripts/m3-offline.mjs`, 0 precached, cached on first use). Not supported: type checking, packages other than react, react-dom and vue (reported as missing), event-handler attributes, Firefox and Safari.
- [x] **M4 · P1** Chrome-verified in `agent-workspace.html` / `scripts/headless-agent.mjs`: pick mode maps saved HTML and compiled React/Vue elements to their source file and line, flags shared tag/class styling and a shared CSS rule, refuses stale picks and opens the editor through the compiled source allowlist. Selection controls offer this-element/all-matching scope and prefill a scoped agent request; the normal before/after diff review, rejection and stale approval paths remain the enforcement. The fixture is `site/cta.html`, not a literal Pomelo page.
- [x] **M5 · P1** Evaluated in `docs/EVALUATIONS.md`: ZIP remains local import; a future local Git layer uses explicit snapshot commits; remote push is a separate authorized action with retry after a failed push. No remote Git integration is enabled.
- [x] **M6 · P1** Evaluated in `docs/EVALUATIONS.md`: browser runtimes carry licensing, cross-origin isolation and offline constraints; not enabled. Static preview stays the default sandbox; terminal/HMR require the listed acceptance evidence later.
- [x] **M7 · P2** Compare dialog renders 390/768/1440 iframes with renderer, saved revision and entry recorded; layout record download excludes private content. Opt-in local captures via `npm run capture:responsive` produce PNGs plus a JSON manifest with renderer, viewport, revision and pixel hash (tested against the sample).
- [x] **M8 · Separate decision** Boundary decision recorded in `docs/EVALUATIONS.md`: no automatic remote sync/inspection; separate origin and explicit authorization required; Iframe embedding and CSP framing considered before any integration.

## Own engine and agent harness proposal

Owner direction 2026-12-19: we can always build our own engine in Rust WASM. [docs/HARNESS-REFERENCE-PLAN.md](docs/HARNESS-REFERENCE-PLAN.md) proposes the engine (a deterministic core with no I/O), the ideas borrowed from DeepSeek Harness as a design reference only, and phases A to G with acceptance examples. Status: Phases A-F built (E3 patch and E5 search index included; browser engine replay added); real-key runs and the E8 Rust compiler replacement remain open. The PRD 5.1 amendment text is drafted in `docs/PRD-5.1-OWN-ENGINE-AMENDMENT.md`.

- [x] Amend PRD 5.1 to record the own-engine direction (repo amendment text in `docs/PRD-5.1-OWN-ENGINE-AMENDMENT.md`; external KB item needs the owner to paste it)
- [x] E3 patch parse and validate in `studio-core` (plus E5 search index; native 100 tests and browser WASM exports verified by `npm run test:replay`)
- [x] Phase A session event log (engine E1 plus IndexedDB host): built 2026-12-19, deviations listed in docs/HARNESS-REFERENCE-PLAN.md
- [x] Phase B tool pipeline hardening (result bound and spill, offset reads, parallel reads, queued WASM calls): built 2026-12-19, deviations in docs/HARNESS-REFERENCE-PLAN.md
- [x] Phase C context management (token meter, pruning, compaction, overflow retry, context indicator): built 2026-12-19, deviations in docs/HARNESS-REFERENCE-PLAN.md
- [x] Phase D failure codes and retry policy (mapper, retry decision, idle watchdog, Stop cancels waits): built 2026-12-19, deviations in docs/HARNESS-REFERENCE-PLAN.md
- [x] Phase E agent features (prompt sections, todo_write, plan review, ask_user_question): built 2026-12-19, deviations in docs/HARNESS-REFERENCE-PLAN.md
- [x] Anthropic and OpenRouter in the agent workspace Settings (fake-key request checks only; real-key runs pending)
- [x] Agent workspace composer (2026-12-19): model button with provider limits, missing-key notice, status line above the prompt, Enter to send, 44 px controls; searchable model box that keeps typed names; OpenRouter provider limits (`provider.only`)
- [x] Phase F native replay plus browser engine/Workspace replay (`replay-test.html`, `npm run test:replay`); feeding recorded model replies through the whole app's model transport remains open
- [ ] Real-key runs of OpenAI, Anthropic and OpenRouter (tool calling, `/models/user` and `/endpoints` response shapes, CORS) are still unverified — blocked in this environment: no provider keys in env or `.env`; fake-key/provider shape tests pass.
- [x] Export the session log so recordings can come from real runs (History dialog and Export log download verified in headless Chrome)
- [x] Phase F browser engine replay done, E5 search index done, E8 independent compiler built: lazy first-use caching measured; `crates/studio-compiler` uses Oxc and passes native tests; WASM loads in Node and measures 2.4 MB raw / 863 KB gzip vs esbuild wasm 14 MB raw / 3.8 MB gzip. Preview bundling still uses esbuild; Vue SFC/module bundler integration remains a future integration task.
- [x] Workspace UI rework (2026-12-24): Local mock removed from the product, first-run key prompt and example requests, session menu, resizable panels, light/dark theme, English and Simplified Chinese, app version with automatic updates when idle. iOS pinch zoom and safe areas remain unverified on a device.
- [x] Answers and conversations (2026-12-24 and 2026-12-25, versions 1.2.0 to 1.26.2): Markdown answers and plans with coloured code; copy and download of an answer or the whole conversation; the files each turn changed, with their diff, restore and undo; a list of earlier conversations that can be reopened with all turns, deleted one by one or all at once, and searched by title, date and content. Verified with the scripted model in headless Chrome, and the released versions on the live site. Not tested with a real model or on an iPhone.
- [ ] Delete the saved large tool results of a conversation together with it: call `SpillStore.purge` after `deleteSessions` in `src/agent-workspace.ts`, clean up what earlier deletions left in `studio-spill`, and cover both in the browser suite (see Known risks).
- [x] Review of the reopened conversations (2026-12-25, versions 1.26.3 to 1.26.6): one unreadable conversation no longer blocks the app or the list, a key saved after it was logged is removed when the log is read, the model is told when files changed since it last saw them, a failed request or an approved plan no longer follows the user into another conversation, and a conversation that cannot be opened leaves the tab with the one it had. Tests: `src/session-test.ts` and the `--session` flow of `scripts/headless-agent.mjs`, which fails on the code before the fixes.
- [ ] Fix what that review left open (each described under Known risks): the content search, Send after a full storage, the closed database connection, the log export and the two display faults.
- [ ] Run the `--session` flow in `npm run verify`. It takes about 50 seconds, and nothing that CI runs covers changing between conversations in the page.

## Later
- [x] Local Git, code-execution sandbox decision (`docs/EVALUATIONS.md`)
- [x] Export secret-scan test (saved keys absent from archive/session export), recovery dialog (missing-blob modal only; routine orphan collection does not block), and session journal/export verified in Chrome
- [x] Split crates per PRD, rebuild app in React + TypeScript — IMPLEMENTED: Cargo workspace now has `studio-contract`, pure `studio-core`, thin `studio-wasm`, and independent `studio-compiler`; `agent-workspace.html` mounts React 18 + TSX `src/app/main.tsx`/`Shell.tsx`, attaching existing TypeScript controllers to its DOM ids. Full `apps/web`/`packages` directory move remains a later layout refactor.
- [ ] Test on real Safari/iPhone and Firefox — real Safari 27.2 and Firefox 159 pass preview + browser suites (React shell included); Playwright WebKit iPhone 15 profile (393px mobile, OPFS/locks) also passes Ready + preview. Real iPhone simulator/device unavailable (`xcrun simctl` missing), so hardware iPhone remains unverified

## Known risks
- Deleting a conversation leaves its oversized tool results (above 100,000 characters) in this browser's private storage (`studio-spill/<sessionId>`). The app cannot open them any more, but they stay until the site data is cleared. Found 2026-12-25 while checking this documentation against the code; the deletion was added without this step.
- The first live check of 1.24.0 saw no update within 90 seconds; the other releases of 2026-12-25 updated in 7 to 14 seconds. A cached `sw.js` on the server side is likely but not proven. No data is at risk, because the page checks again later.
- The conversation search shows a `<br>` from a Markdown table as it was written.
- One conversation whose log cannot be read stops the search in the content of all of them (`readContents` in `src/agent-workspace.ts` gives up at the first error). The search by title and date still works.
- When storage is still full at the end of a run, Send stays disabled until the page is reloaded, also after space was freed. A single failed write no longer does this (5c84a50).
- When the browser closes the database connection while the app is open, for example because the site data is cleared, New session, the conversation list and Send fail until the page is reloaded, and the message does not say so.
- **Export log** followed at once by **New session** saves no file and shows no error, because `exportSessionLog` reads the current session again after it waited.
- Display only: on a phone a fast double tap on **Earlier conversations** opens the conversation that appears under the finger, and the latest turn of a reopened conversation calls a file "Undone" when a later conversation changed it back.
- `npm run test:pwa` failed once at "Retry update" under very heavy machine load (2026-12-25) and passed in the four runs after; the cause was not found.
- Preview WebRTC is stopped by removing the constructors inside the frame, not by the browser. Two ways around it were tested (direct use, a child frame); the check behind the "Run scripts" toggle does not test WebRTC, only the S6 suite does. It depends on the sandbox never getting `allow-same-origin`.
- `scripts/headless-agent.mjs` reads the hint above the prompt right after a provider is picked, without waiting. It failed once in a full `npm run verify` under heavy machine load (2026-12-25) and passed in three runs after; not fixed.
- Search exists twice in the engine: the search tool uses `grep`, while `SearchIndex` (E5) is built, tested and exported but not used by the app. Which one stays is an open owner decision.
- Safari below 26 has no `createWritable`: `OpfsStore` probes it and the host falls back to IndexedDB; real Safari 27.2 passes, but iPhone/iOS execution is still unverified
- iOS may evict storage after 7 days of non-use; local storage is not a backup
- Direct long-lived keys in the browser carry XSS/extension risk; private pilot first
- KB items for PRD V1.0 and V1.1 both exist; V1.1 governs
