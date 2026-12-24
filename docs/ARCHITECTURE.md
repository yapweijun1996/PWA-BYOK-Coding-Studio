# Architecture: Browser-First + Serverless + Rust WASM + pi-ai

Status: ADOPTED 2026-12-17. Aligned with PRD V1.1 (`PWA-BYOK-Coding-Studio-PRD-V1.1.md`, governing ADR-001 in KB `pwa-byok-coding-studio`).
If this file and the PRD disagree, the PRD wins. Items marked UNVERIFIED have not been tested.

## 1. Decision

| Pillar | Meaning |
|---|---|
| Browser-first | All logic runs in the browser (static HTTPS PWA). |
| Serverless | No app-owned backend, proxy, database, account service or remote worker. Static hosting only. Provider APIs and the user's LM Studio are external services, not our backend. |
| Rust WASM | Our own engine, built in-house (owner direction 2026-12-19: we can always build our own engine in Rust WASM). Computation and state decisions only, with no I/O: today diff and search; proposed session log, context, tool rules, patch and loop state. Runs in a dedicated Web Worker. See [HARNESS-REFERENCE-PLAN.md](HARNESS-REFERENCE-PLAN.md) section 6. |
| pi-ai | `@earendil-works/pi-ai` is the single LLM layer. `@earendil-works/pi-agent-core` is the evaluated agent loop (PRD AG-01). |

Pi CLI is not used. Not promised: native shell, Docker, native builds, background jobs after the tab closes.

## 2. Ownership rules (single source of truth)

- **TypeScript owns everything with authority:** UI, provider adapters, API keys, OPFS/IndexedDB, the tool dispatcher, permissions and approvals.
- **Rust owns computation only:** `(bytes/text, args) -> result`, or for the proposed engine `(input, state) -> (effects, state)`. It never touches network, storage or keys, and it cannot grant or bypass any permission. The TypeScript host performs every effect. Patch handling means parse, validate and detect conflicts; the TypeScript dispatcher decides whether to write (PRD WA-05).
- **API keys are saved only encrypted** (decision 2026-12-19, replacing the earlier memory-only rule of PRD BY-07 and SC-03 at the owner's request: end users must not be asked to remember or retype keys). `src/llm/key-store.ts` writes each key to its own IndexedDB database (`studio-keys`) as AES-GCM ciphertext; the wrapping key is a non-extractable `CryptoKey` in the same database, so no passphrase is involved. This protects a copied database file or backup. It does **not** protect against script running in this origin, which can ask the browser to decrypt: the key is exactly as exposed as while it is typed into the page. Keys are never written to OPFS, localStorage, sessionStorage, service-worker caches, exports, the session log (redacted before writing) or WASM. **Remove saved keys** in Settings deletes them. A passphrase vault is NOT planned.
- **The agent never holds authority.** Every tool call goes through `beforeToolCall` and the dispatcher, which checks workspace, path, operation and revision. Prompts, repo files and tool output are untrusted data (SC-07).
- The Service Worker precaches the app shell and caches the preview compiler WASM on first use. Each build has its own cache, pages and assets come from the active build's cache only, and the previously activated cache is kept for tabs still running it. The Vite plugin emits the worker only after bundle output succeeds. Cross-origin provider requests are not cached.
- The agent coordinator wires the UI to `src/agent/change-review.ts` (review panel and cancellation) and `src/llm/model-runtime.ts` (model selection, context limits and retry timing). The panel returns a decision only. The dispatcher still consumes the approval grant and checks the workspace revision before writing.
- `src/llm/credentials.ts` owns in-tab values, pending device operations and their status. `KeyStore` serializes persistent operations. React subscribes to the status string only; its isolated status component owns that text. The static shell mounts once. TypeScript controllers own the remaining form fields, dialogs and editor contents; never update the same DOM property from both layers.
- `src/agent/workspace-target.ts` owns the agent target and pick validation. Local samples and restored copies are not agent targets. A pick must match the viewed handle, workspace id and revision when composed and after refresh before dispatch. Clearing the composer or loading an example drops the binding. The dispatcher independently binds each approval to its workspace, arguments and revision.
- `openWorkspaceStore` checks existing manifests before choosing a backend. Conflicting manifests block opening. A best-effort local storage hint can veto a backend change for an agent workspace when a browser API disappears. It does not replace the manifest or authorize migration. When storage metadata has been cleared, an inaccessible backend cannot be reliably detected.

## 3. Runtime layout

```
Main thread (trusted app origin)           Web Worker (Rust WASM)              Isolated preview context
 UI: tree, editor, chat, diff, terminal     studio-wasm: diff / hash /          opaque sandbox or separate
 pi-ai + pi-agent-core (agent loop)         patch validate / search /           origin; no keys, no app storage
 tool dispatcher + policy + approvals       path normalize
 in-memory key adapter  --fetch-->  Provider APIs (OpenAI, Anthropic, Gemini, OpenRouter, LM Studio)
 workspace service --> OPFS or IndexedDB (manifest, snapshots, file blobs); IndexedDB (sessions and event journal)
```

## 4. Target repository layout (PRD 5.3)

```
apps/web/            React + TypeScript PWA (current vanilla-JS pages are throwaway spikes)
packages/            pi-browser, workspace (VFS), policy, browser-tools, preview, contracts, ui
crates/              studio-core (pure logic), studio-wasm (wasm-bindgen facade), studio-contract (serde types)
tests/               fixtures, e2e, security
```
Status 2026-12-20: the Rust engine is a Cargo workspace with `crates/studio-contract` (shared serde types), `crates/studio-core` (pure logic, no wasm-bindgen), `crates/studio-wasm` (thin wasm-bindgen facade) and `crates/studio-compiler` (independent Oxc TypeScript/JSX compiler). The workspace page now mounts a React 18 + TypeScript shell (`src/app/main.tsx`, `src/app/Shell.tsx`) synchronously and attaches the existing TypeScript controllers to its DOM ids. The target `apps/web/` and `packages/` folder split is still a later move; VFS, dispatcher, preview and test pages remain under `src/`.

### Production asset budgets and [runtime measurements](RUNTIME-PROFILE.md)

`npm run test:budget` measures raw bytes from the production build, not network transfer, startup time or heap usage. The baseline is about 4.29 MB of precached files (root alias excluded), including 1.12 MB of engine WASM and 0.80 MB of Vue compiler JS. The 13.98 MB esbuild WASM must stay out of precache. Limits live in `scripts/check-budget.mjs`. Investigate growth before changing a limit. For runtime comparisons record browser, hardware, cache state, project fixture and median across repeated runs; do not infer mobile performance from asset sizes.

## 5. Evidence status

| Item | Status | Evidence |
|---|---|---|
| pi-ai bundles for the browser (Vite) | VERIFIED | build passes, lazy provider chunks |
| Text streaming direct from browser: OpenAI, OpenRouter, Google, Anthropic, self-hosted OpenAI-compatible | VERIFIED (text only) | owner screenshots, "pong" replies. Not tool calling, not a release gate. |
| pi-agent-core in a real browser: tool-call loop + policy hook | VERIFIED against a scripted mock only | headless Chrome, 9/9 checks (`s1.html`, `scripts/mock-llm.mjs`) |
| Single-file agent review and OPFS commit | VERIFIED against a scripted mock only | `scripts/headless-agent.mjs` exercises the review UI, stop/reject, create/edit/delete/move, persisted content, duplicate approval clicks, and stale approval after another tab commits |
| Multi-file patch review and OPFS commit | VERIFIED against a scripted mock only | `scripts/headless-agent.mjs` checks the grouped diff, reject/stop, stale approval from a second tab, and both files reopening at one new revision. VFS tests check operation order and content binding, invalid paths, replay, and atomic failure at the workspace file limit. |
| OpenAI tool calling in Chrome | VERIFIED for S1 | Production build, `gpt-4.1-mini`, 8/8 S1 checks. OpenAI received the synthetic read result and attempted a delete. The local hook blocked the delete and the fixture file remained present. |
| OpenAI patch review and OPFS commit | VERIFIED in headless Chrome | Production build, `gpt-4.1-mini`. The model proposed changes to two fixture files. The files remained at revision 1 while the diff awaited approval. Approval published revision 2, and a reopened tab read both files from OPFS. Confirmed undo restored both files to their original state at revision 3. |
| Tool calling and OPFS changes with Anthropic and OpenRouter | UNVERIFIED with real keys | Offered in the workspace demo since 2026-12-19. Verified only with a fake key against the real hosts: request target, auth header, key kept out of the log, a 401 mapped and not retried. Google and self-hosted endpoints are not offered. |
| PWA shell: manifest, icons, precache service worker | VERIFIED in headless Chrome | Production manifest and icons verified. Zero Chrome installability errors; service worker controls the page and serves the shell offline; mobile 390px viewport launches. Real-device installation remains unverified. |
| Rust WASM compile, Worker call, parity with JS | VERIFIED | Cargo workspace split into `studio-contract`, pure `studio-core`, thin `studio-wasm`, independent `studio-compiler`; `cargo test --workspace` passes 108 tests. |
| VFS: content-addressed blobs, atomic manifest commit, CAS conflicts, limits, snapshots, crash recovery, tamper detection (`src/vfs`) | VERIFIED in real Chrome, Safari 27.2 and Firefox 159 | `vfs-test.html` passed 162 checks across memory, OPFS, and IndexedDB, including multi-tab delete/re-add recovery, durable undo, read-only dispatch, cancelled commits, patch approval, and ZIP round trips. |
| Tool dispatcher with one-time, argument- and revision-bound approvals; strict args; Rust regex search through the Worker (`src/tools`) | VERIFIED in real Chrome | same suite |
| ZIP import/export (`src/vfs/zip.ts`): atomic, zip-slip / symlink / encrypted / ZIP64 / CRC / zip-bomb / lying-header rejection, SHA-256 manifest verify, export exclusions | VERIFIED in real Chrome | `vfs-test.html` 25 hostile-archive cases, workspace untouched on every failure; mutation-tested |
| Local file editor and ZIP recovery from the workspace page | VERIFIED in headless Chrome | Tests cover jumping to a line, scrolling line numbers, colored draft and agent diffs, unlock, cancel, save and relock, stale-save draft preservation, UTF-8 BOM, and unchanged line endings. ZIP coverage includes filtering, sorting, full export and restore, truncated archive rejection, and reopening the isolated restore. |
| Two real tabs writing one OPFS workspace (`multitab.html`, `scripts/headless-multi.mjs`) | VERIFIED in real Chrome | 2 x 100 concurrent commits: 200/200 kept with Web Locks; with locks disabled 52 commits lost (negative control) |
| Static website preview | VERIFIED in headless Chrome | Saved and ZIP-restored HTML, local styles and raster images render at 390 and 768 px. Draft cancellation preserves the saved view. Offline reopen, Stop, workspace switching and external request denial were exercised. |
| React shell and browser suites (`src/app/main.tsx`, `src/app/Shell.tsx`, `replay-test.html`) | VERIFIED in Chrome, Safari 27.2, Firefox 159 | The workspace page mounts React 18 + TSX synchronously before existing TypeScript controllers attach. Tools 34/34, session 26/26, VFS 162/162, replay 3/3 pass in Chrome and Firefox and Safari; WebKit iPhone 15 profile passes Ready + preview. Real iPhone hardware is unverified. |
| Independent compiler E8 prototype (`crates/studio-compiler`) | VERIFIED natively and in WASM | 6 native tests pass; WASM loaded in Node compiled TSX; 2.4 MB raw / 863 KB gzip versus esbuild wasm 14 MB raw / 3.8 MB gzip. Preview integration and Vue SFC/module bundling remain open. |
| IndexedDB editor fallback, quota thresholds, executable site preview, recovery dialog and session journal | VERIFIED in headless Chrome | Conflict comparison dialog, bounded persistence request, offline executable preview and session export are exercised by `scripts/headless-agent.mjs`; real Safari/Firefox also pass the browser suites. |
| Local Git and optional WebContainer/M6 browser runtime | NOT STARTED (decision recorded) | Evaluated in `docs/EVALUATIONS.md`; no integration enabled. |

### 5.1 Run the agent review demo

Start the scripted test server and Vite in separate terminals. The server is for tests only; the app has no option to select it.

```powershell
node scripts/mock-llm.mjs
npm run dev -- --port 4178 --strictPort
```

Open `http://127.0.0.1:4178/agent-workspace.html`. Agent requests need a provider key (**Add API key**). To exercise them without one, run `node scripts/headless-agent.mjs`: it enters a fake OpenRouter key and redirects provider requests to the scripted server through Chrome's debugging protocol. Every provider shares one local workspace, **My workspace**, on the current browser origin. It requires Web Locks. Files and revisions persist across visits. Pending approvals belong to the current run.

The `propose_patch` tool accepts up to 16 independent put, delete, or move operations. The dispatcher normalizes paths, checks scope, and rejects duplicates, case collisions within the patch, and ancestor/descendant overlaps. One approval binds the tool and ordered operations to their workspace and base revision. The review shows the per-file changes and accepts or rejects the entire group. Input is limited to UTF-8 text, up to 256,000 bytes per file side and 1,024,000 bytes across the preview. A pending review never holds the workspace lock. The dispatcher rechecks the approval and revision, then calls `Workspace.commit` once. Commit validates the full operation list and publishes one manifest under Web Locks.

Tool results are bounded before they reach the model (`src/tools/result-bound.ts`, `src/tools/spill-store.ts`). `read_file` returns at most 32,000 characters per call: a larger file gives a head, a tail, `totalChars` and `nextOffset`, and `offset` plus `max_chars` read any window (never splitting a UTF-16 pair). Any other result above 100,000 characters keeps a head and tail inline and the full text in OPFS (`studio-spill/<sessionId>/<id>`), readable through the `read_spill` tool; if the save fails the whole result stays inline. Spill files are a per-session convenience cache: `SpillStore.purge(sessionId)` removes them, and must be called wherever a session is deleted (no UI deletes sessions yet). Read tools declare `executionMode: 'parallel'` and mutating tools `'sequential'`; pi-agent-core runs a step in source order as soon as it holds one sequential call. `WasmTools` queues overlapping requests instead of failing them. The tool set and the mode are fixed when a run starts and the mode picker is disabled while it runs, so a step cannot change them.

In **Settings**, choose **OpenAI (gpt-4.1-mini)**, **Anthropic (Claude Sonnet 5.5)** or **OpenRouter**, enter a key in the password field and optionally pick a model. Model (and, for OpenRouter, Only use these providers) are searchable list boxes (`src/ui/combobox.ts`, the ARIA combobox pattern): type to filter, arrow keys and Enter to choose, Escape to close. Any model name can be typed: a name no list knows is kept when the user presses Enter on its row or leaves the box, and is used with assumed limits (128k context, 16k output; the note under the box says so), borrowing API and settings from a known model of the same provider. Dot segments and other malformed names are refused. For OpenRouter, once a model is chosen the app asks OpenRouter which companies serve it (`/models/{id}/endpoints`, public, tool-capable endpoints only, with prices); choosing one or more adds `provider.only` to the request body (`onPayload`), none leaves routing to OpenRouter. The choice is saved with the model and survives a reload. Long lists show the first 100 matches and say how many more are hidden; **Load models** asks the provider which models the key can use. For OpenRouter, models the provider lists but pi-ai's catalog lacks are built from the listing (context length, output limit, price, modalities) on top of a catalog model of the same API, and only when the provider says they support tools; they are remembered in localStorage (not secret) so a saved choice still resolves. Their limits and prices are the provider's claims, not tested. Keys and model choices of every provider are kept (keys encrypted on this device, see section 2), so switching providers or reloading loses nothing; `src/llm/providers.ts` is the one table behind the list. The chosen provider receives the submitted request and tool output from My workspace. **Remove saved keys** forgets them. The composer streams each run into the side panel. Each submission is a new turn of the workspace's active session: the model's history is derived from the session log (section 11), so a reload keeps the conversation, and **New session** starts an empty one. A request stays available to retry after a provider failure, stop, or stale proposal when the run made no changes. Ask and Plan receive only read tools. The dispatcher also rejects mutations in those modes. Code uses the existing approval workflow and requires a closed edit draft before it can run.

**Composer (2026-12-19).** The line above the prompt is a button naming provider and model, plus `only <providers>` and `custom model` when they apply, and it opens Settings (at the key field when the key is missing, otherwise at the model). Without a key the status line reads **Add an API key to start** instead of **Ready**, and **Add API key** takes the place of Send. Stop takes the same place during a run, so there is one primary action at a time. An empty conversation lists example requests (`src/agent/examples.ts`) that fill the prompt without sending. History and Export log are in the ⋯ menu. Run status and errors sit directly above the prompt in one `aria-live="polite"` line, red for failures. Enter sends and Shift+Enter starts a new line; Ctrl/Cmd+Enter also sends; on touch screens (`hover: none` and `pointer: coarse`) Enter stays a new line, and text being composed with an IME is never sent. Send, Stop, the Mode select and the model button are at least 44 px tall; the Mode select has a visible label.

On desktop, the workspace fills the window with independently scrollable Explorer, Editor, and Agent panels. Separators between the panels resize Explorer (220 to 480 px) and Agent (300 to 800 px) by pointer or arrow keys; double-click or Enter restores the default, and widths persist in localStorage (`src/ui/pane-resize.ts`). Narrow layouts switch between panels and open the editor when an agent proposal needs review. The status bar shows the revision of the open workspace and the browser's online or offline state. The editor opens the first eligible file in read-only mode. Syntax highlighting uses a lazy-loaded Highlight.js bundle and follows the textarea's viewport. The textarea owns selection, input and saved text. Local edits use the workspace transaction with the revision and file hash from the opened version. A failed save exposes **Copy draft**. Explorer provides ZIP export and opens the verified restore dialog. See the [OPFS inspection and backup guide](OPFS-GUIDE.md) for the workflow and Console examples.

Explorer checkpoints reuse the existing revision snapshots. Local saves and approved Code changes publish one automatic undo record with the file manifest under the workspace lock. Recovery and garbage collection retain blobs referenced by the active manifest, the undo record, and named checkpoints. A restore rechecks the revision displayed during confirmation and publishes a new revision. It keeps the state immediately before restoration as the next undo point.

**App updates.** `package.json` holds the version; the build adds the short commit and writes both into the page and `sw.js`. A new version downloads in the background and waits. `src/pwa/updates.ts` installs it by itself once every open tab is idle, then reloads and returns to the same provider, mode, panel, workspace and file. A tab is not idle during an agent run, approval or question, a file edit, unsent prompt text, an open dialog, a workspace or ZIP operation, with a key kept only in that tab, while the preview has focus, or within a minute of the last input while visible. Busy tabs hold the Web Lock `byok-update` shared and the installing tab needs it exclusively. Each build gets one automatic attempt per tab; **Update now** in the header and **Check for updates** in Settings do the same by hand. `npm run test:pwa` covers install, automatic and manual update, two tabs, broken deployments and the move from the first service worker.

**Agent output.** `src/ui/agent-output.ts` turns the messages of a run into what the user sees: answers, questions with their answer, one short line per tool step, notices, and the files the turn changed (`src/ui/changed-files.ts`: the net result the workspace reported, taken from the log so compaction cannot shorten it). The path of a file that was not deleted is a button that opens it in the editor, in the agent's workspace even when another one is on screen; an open draft stays and the status line says why. Tool data is never shown there; Session history has it in full. Answers are Markdown and untrusted: `src/ui/markdown.ts` uses `marked` only to split the text into tokens and creates every node itself, so HTML is shown as text, images are never loaded (the alt text links to them) and links open only `http(s)` or `mailto` in a new tab. Code blocks are coloured by the same lazy highlight.js chunk as the editor (`src/tools/code-highlight.ts`) and have a Copy button. **Copy answer** and **Download .md** below the output take the model's own words of the turn as Markdown, without steps, questions and notices. While an answer streams, finished blocks keep their nodes. Keys are redacted before the text is split. **Download conversation** in the session menu (`src/ui/transcript.ts`) writes every turn to one Markdown file: requests, answers, questions, plans with the user's decision, and the files the turn changed as the workspace reported them. It reads the log, so turns that compaction removed from the model's history are included. The plan in the review panel uses the same layout. Because a plan is approved from it, nothing the model wrote is hidden: link definitions, targets of links that do not work and link titles are written out, and every link shows its address after its text. Notices stay plain text.

**Theme and language.** Both are set in Settings, default to the system and persist in localStorage. `agent-workspace.html` sets `data-theme` before the first paint, `src/ui/theme.ts` keeps it current, and every colour is a custom property with a dark and a light value in `src/agent-workspace.css`; a unit test holds both palettes to WCAG AA. `src/i18n/en.ts` defines the text keys and `src/i18n/zh-CN.ts` must match them to compile. Changing the language reloads the page unless that would lose work. Text sent to the model as instructions, tool results and session log entries stay English.

The production PWA starts at the workspace and precaches its shell. After the service worker takes control, navigation serves the cached workspace URL, online or offline. Agent requests wait for a connection and local OPFS saves continue. Add `--offline` to the Chrome test on a production preview to exercise offline reload.

Run `node scripts/headless-agent.mjs` to test the agent flows against the scripted server in an isolated Chrome profile. Use `node scripts/headless-agent.mjs --openai http://127.0.0.1:4185/agent-workspace.html` to test a free-text OpenAI request against a trusted Vite preview server on port 4185. The opt-in test reads `OPENAI_API_KEY` from the ignored local `.env` file and inserts it into the password field. It verifies the two changes against fresh fixture files before approving. Selective per-file or per-hunk acceptance is pending.

### 5.2 Measured value of Rust WASM (headless Chrome, one machine, medians of 3; run-to-run noise about 40%, ordering stable)

| Operation | JS | Rust WASM (in a Worker) | Decision |
|---|---|---|---|
| SHA-256, 2000 x 1 KB | `crypto.subtle` 23 ms | 218 ms round trip | JS (`crypto.subtle`). Rust hash code removed. |
| SHA-256, 50 x 1 MB | `crypto.subtle` 87 ms | 559 ms | JS |
| SHA-256, 1 x 32 MB | `crypto.subtle` 47 ms | 417 ms | JS |
| Regex grep, 8 MB / 200k lines (JSON boundary) | 23 ms | 220 ms | JS for plain grep; WASM only if an index stays inside WASM |
| Line diff, 1k lines | jsdiff 0.4-2 ms | 1.5-3 ms | JS |
| Line diff, 20k lines | jsdiff 14-21 ms | 15-26 ms | about equal; JS is simpler |
| Line diff, 100k lines (4 MB) | jsdiff 188-274 ms | 75-111 ms | WASM about 2.5x faster, and off the UI thread |

Rule (PRD 5.1: "prefer JS when smaller or faster"): benchmark every candidate against a JS baseline before keeping it in Rust. Today only large-file diff clearly justifies WASM. A fair caveat: jsdiff could also run in a Worker, which would remove the off-thread advantage, so the remaining WASM gain is raw speed on large inputs. Other candidates (patch validation, indexed search kept inside WASM, path normalization) are not yet measured.

Owner direction 2026-12-19: the project can always build its own engine in Rust WASM, so a measurement no longer decides alone whether a component is written in Rust. The measurements above stand and the practice continues: every engine component is benchmarked against a JS baseline and its row is added here whichever side wins. The hash and grep rows show the cost to design around, which is moving large data across the Worker and WASM boundary on each call. This direction differs from the PRD 5.1 wording quoted above; the PRD governs and needs an amendment ([HARNESS-REFERENCE-PLAN.md](HARNESS-REFERENCE-PLAN.md) section 8).

Provider findings: self-hosted servers may allow only a few CORS headers, so the OpenAI SDK's `x-stainless-*` headers must be stripped; Origin allow-lists must include the PWA origin; keyless servers still need a placeholder `apiKey`; Bedrock and OAuth are Node-only (not supported).

## 6. Constraints that shape the design

- Custom endpoints (e.g. LM Studio at a user-typed URL) conflict with a strict production CSP `connect-src`. Built-in providers can be pre-approved; custom origins may need a separate static deployment or stay unavailable (PRD 6).
- Direct long-lived keys in a browser carry residual risk (XSS, extensions). Private pilot first; public release needs a provider-by-provider policy review (PRD D01).
- Code sent to a cloud model leaves the device; the UI must disclose this and exclude sensitive files by default (SC-10).

## 7. Open decisions (PRD section 14)

Code-execution sandbox (WebContainer / QuickJS / none for P0); OPFS + IndexedDB commit protocol; local Git via isomorphic-git; Monaco on mobile; public vs private release.

### 7.1 Web Development Studio proposal

The [Web Development Studio design](WEB-DEVELOPMENT-STUDIO.md) describes local website preview beside the editor. The static preview reads a specific saved revision from the selected OPFS workspace under a shared Web Lock. A local save, approved workspace commit, or checkpoint restoration refreshes the preview for that workspace. Unsaved drafts stay in the editor.

The preview builder parses project HTML and CSS as data. It emits allowlisted markup, rewrites permitted local raster resources to data URLs, and presents the result in an opaque sandboxed iframe with a restrictive Content Security Policy. Workspace paths use the same protected-path filter as export. The preview bounds input files, encoded images, decoded dimensions and markup depth. Stop and workspace switching remove the iframe and discard obsolete render work. [Iframe sandbox](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe#sandbox) · [CSP default-src](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/default-src)

### 7.2 Scripts, compilation and picking (verified in headless Chrome 159 only)

- **Isolation (S6).** Project scripts run only in an iframe with `sandbox="allow-scripts"` (opaque origin) and a CSP that allows inline scripts and nothing else. The Studio page must carry `frame-src about:`; without it a project could navigate its own frame to an external address (observed in the S6 suite). `npm run test:s6` runs 36 cases against an independent request-counting server: parent and storage access, 21 request types, 6 navigation types, forged or oversized or replayed messages, a message flood, Stop, and a hung script.
- **Bridge.** `src/tools/preview-bridge.ts` is the only channel from a frame. Messages are bounded text with channel, nonce, generation and an increasing sequence number, and the sender must be the registered frame. Types are `log`, `result` and `pick`. Console lines are tagged with the revision the Studio rendered, never one the project claims.
- **Gate.** The "Run scripts" and "Pick" toggles are off by default. Turning one on runs a small isolation probe first and stays off if it fails. The probe is necessary, not sufficient: only the S6 suite is evidence for a configuration.
- **Compilation.** Module scripts and `.ts`, `.tsx`, `.jsx` and `.vue` sources bundle into one script with esbuild-wasm and the Vue SFC compiler, both loaded on first use. React 18 and Vue 3 runtimes ship in the app. Other packages are reported as missing. Types are stripped, not checked. The esbuild wasm is 13.9 MB and is cached by the service worker on first preview use rather than precached at install (`scripts/m3-offline.mjs` verifies both).
- **Pick.** In pick mode each element of the saved HTML page or compiled React/Vue component carries its source file, line and column. A click reports tag, classes, source position, how many elements share that tag and class list, and the matching CSS rule when it styles more than one element. The frame names only the page it was built from; source paths are accepted only from that render's compiled graph. Open source jumps to that line in the editor and is refused if the saved revision changed. In the active agent workspace, selection controls can switch the scope to one element or all matching elements and prefill a scoped request for the agent; the review still uses the before/after diff and approval.
- **Run.** `node scripts/s6-run.mjs` (S6), `node scripts/m3-offline.mjs <url>` (M3 offline reload on a production build), and `node scripts/headless-agent.mjs --preview` (compile, scripts and pick flows).

Run `node scripts/headless-agent.mjs --preview http://127.0.0.1:5173/agent-workspace.html` to exercise the preview in an isolated Chrome profile. Add `--offline` and use a production preview URL to verify that the saved project and its static assets reopen offline.

The first renderer would display inert HTML, supported CSS and local assets. Project scripts stay disabled until S6 passes for the browser and hosting configuration. An element selection can suggest source locations to the agent. It grants no file access or write permission. Remote development requires a separate architecture decision.

See the [milestone checklist](../task.md#web-development-studio-proposal) for proposed work and acceptance criteria.

## 8. Feasibility gates (PRD 11.1) and delivery

| Gate | Topic | Status |
|---|---|---|
| S0 | Static hosting, offline shell, no backend traffic | partial (shell built, not verified) |
| S1 | Pi browser bundle and agent-core loop | mock and OpenAI PASS; remaining providers pending |
| S2 | Provider matrix with tool calls | pending |
| S3 | LM Studio real local endpoint | text path PASS on a remote self-hosted server; local-network policy untested |
| S4 | Rust WASM vs JS parity | diff + grep parity PASS; benchmarked (section 5.2); mobile and memory not tested |
| S5 | Storage: OPFS/IDB, crash journal, quota, ZIP, multi-tab | OPFS, crash recovery, limits, ZIP, real two-tab locking PASS; IDB fallback and eviction not done |
| S6 | Preview isolation | Static mode verified in Chrome for opaque origin, network and navigation denial, and teardown. Executable project isolation and any future frame messaging bridge remain pending. |
| S7 to S9 | WebContainer, Git, release hardening | not started |

Phases: 0 feasibility, 1 local workspace and compute, 2 BYOK agent MVP, 3 quality, 4 experimental.

## 9. Browser-compatibility research (2026-12-17, web research; NOT yet tested in those browsers)

Our verified evidence is headless Chrome only. Findings from public sources that change the plan:

| Platform feature we depend on | Finding | Impact | Action |
|---|---|---|---|
| OPFS `createWritable()` (used by `OpfsStore.put` in `src/vfs/store.ts`) | Safari added it only in Safari 26 (MDN data, WebKit release notes). Before that, the only OPFS write path in Safari was `createSyncAccessHandle()` inside a Worker. | Probe + IndexedDB fallback implemented. Real Safari 27.2 passes VFS 162/162; real iPhone remains unverified. | Keep the fallback; test on a real iPhone when available. |
| `DecompressionStream('deflate-raw')` (ZIP import/export) | Compression Streams are Baseline since 2023 (Firefox 113, Safari 16.4). The search could not confirm the `deflate-raw` format row for Safari and Firefox. | Feature-tested; real Safari 27.2 and Firefox 159 pass the VFS/ZIP suite. | Keep disabling ZIP when unsupported; verify at startup. |
| Web Locks (single-writer lock) | Baseline widely available (Safari 15.4+). A 2022 WebKit report described different behaviour inside Workers; its current status is unconfirmed. | Low for main-thread use. Re-test if the workspace moves into a Worker. | Keep the lock in the main thread, or re-run `multitab.html` on Safari first. |
| Storage durability on iOS | Safari caps script-writable storage after 7 days without use. Home-screen web apps count their own days of use and are reported as exempt, but there are bug reports of data loss. Whether `navigator.storage.persist()` is honoured on iOS is not confirmed. | Offline work could be lost. | Call `persist()` on open, show `storageEstimate`, make Export prominent, and never describe local storage as a backup (UI/UX doc section 6 already requires this wording). |

Sources: MDN `FileSystemFileHandle.createWritable`, WebKit Safari 26 release notes, MDN Compression Streams, MDN/web-features Web Locks, WebKit bugs 209501 / 232302, web.dev storage-for-the-web.

## 10. UI/UX design V1.0 traceability (KB item "Premium UI/UX Design V1.0", status: proposed, prototype not runtime-tested)

The design document was written independently of the code. What the implemented core already provides for its screens and gates:

| UI/UX requirement | Backing implementation | Gap |
|---|---|---|
| Review before change; approval bound to patch fingerprint and base revision (5.4, UX-06) | `ApprovalStore` binds the ordered patch to its workspace and revision with a single-use grant and expiry. The dispatcher submits it in one atomic commit. | Selective acceptance of files or hunks and persisted review state are pending. |
| Stale base revision blocks apply, no overwrite (6) | `CONFLICT` via `baseRevision` / `expectHash`; `STALE_REVISION` | Conflict compare view (current/base/proposed) is UI work. |
| Failed import leaves project unchanged; import preview with count/size/invalid paths (5.1) | `planImport` validates everything first; `importZip` is one atomic commit | Preview screen uses `planImport`'s result; it does not return per-entry rejections yet (it throws on the first problem). |
| Storage near quota: warn, export, no default deletion (6) | `storageEstimate()`, `quotaStatus()`, status-bar quota warning, and bounded `persist()` request in the Studio host | iOS persistence remains unconfirmed; real-device verification pending. |
| Recovery: open last durable revision, never claim incomplete patch applied (6) | Manifest is the single commit point; orphan cleanup on open; `missingBlobs` reported with a recovery dialog; persisted session journal and Export log | Real-device recovery drill pending. |
| Snapshot / revert only by explicit action (5.4) | Explorer checkpoints and confirmed undo or restore as a new revision. The workspace checks the revision again before applying. | One automatic undo point per workspace, plus named checkpoints. |
| No key in exports, OPFS, logs (5.7) | Keys never enter the VFS; export manifest holds paths, sizes and hashes only | No automated scan test that an export contains no secret-like strings. |
| Offline editing with durable recovery, quota simulation (UX-03) | OPFS + crash tests PASS | Quota simulation and PWA offline install are untested. |
| Review modes Read-only / Review (5.3) | Ask and Plan expose read tools only. Code proposals use the dispatcher and require approval. | Each run uses the mode chosen at submission. |

The demo has a responsive workspace shell, an expandable file tree, a syntax-highlighted local text editor and a static website preview. The file tree keeps expansion state per workspace in the current tab. File-name filtering expands matching branches temporarily. Full editor integration, a virtual terminal, executable project preview, and session history browsing (the log is stored, only the latest exchange is shown) are pending.

## 11. Session log format v1 (Phase A of [HARNESS-REFERENCE-PLAN.md](HARNESS-REFERENCE-PLAN.md); implemented 2026-12-19)

A session is an append-only list of events. The model's history is derived from the log and never kept beside it. The Rust engine (`crates/studio-core/src/session.rs`) validates, derives and repairs. The TypeScript host stores events in IndexedDB and performs every effect. Types are in `src/session/types.ts`. The engine treats message bodies as opaque JSON, because pi-ai message shapes change between releases.

**Envelope.** `{seq, type, time, data, ignorable?}`. `seq` is contiguous from 1. `time` is supplied by the host. `data` is a JSON object. A reader that meets an unknown type without `ignorable` must refuse the session.

**Types.** `session/start` (seq 1, once, carries the format number), `turn/start`, `turn/end`, `step/start`, `step/end`, `system/message`, `user/message`, `assistant/message`, `assistant/attempt`, `tool/call`, `tool/result`, `approval/asked`, `approval/decided`, and from Phase C `context/prune`, `compaction/start`, `compaction/end`.

**Vocabulary.** A turn is one agent run, from Send to the end of the run (pi-agent-core `agent_start` to `agent_end`). A step is one model request plus the tools it called (pi-agent-core `turn_start` to `turn_end`). Turn end reasons: `completed`, `aborted` (user Stop), `error`, `interrupted` (written by repair).

**Nesting.** `turn/start` only with no open turn. `step/start` only inside an open turn with no open step. Message, tool and approval events only inside an open step. The one exception is the leading `system/message` at seq 2. An open turn or step is a normal state (a run in progress, or a crash); `repair` closes it.

**Derivation.** Model history is every `system/message`, `user/message`, `assistant/message` and `tool/result` in log order. `assistant/attempt` (an assistant message that ended in `error` or `aborted`) never enters history. The leading system message is part of the transcript, so a resumed Agent is created with these messages and pi-agent-core does not add another. Tool or mode changes on a resumed session appear as new `system/message` events written by pi-agent-core.

**Repair** (run once when a session is opened) appends, in this order: a synthetic `tool/result` for each tool call that has none (an error result with `details.code` `TOOL_OUTCOME_UNKNOWN`, telling the model the outcome is unknown and to re-read the files), `approval/decided` with outcome `cancelled` for each approval still pending, `step/end`, then `turn/end` with reason `interrupted`. A provider rejects a tool call without a result, so repair is required before the next request. Approvals are never revived: the approval store lives in memory.

**Context management (Phase C, built 2026-12-19).** The log is never rewritten; only the derived model history shrinks. Three events, all allowed only between turns: `context/prune {seqs}` replaces the content of those tool results with a fixed placeholder (the call and result stay paired); `compaction/start {reason, firstSeq, lastSeq}` and `compaction/end {outcome: applied + summary | cancelled}` bracket a summary request. When a compaction ends `applied`, derive replaces the messages of events `firstSeq..lastSeq` with one user message that begins `[Summary of earlier conversation]`; the leading system message is never part of a span. A `compaction/start` with no end (a reload during the summary request) is closed by repair with `cancelled` and changes nothing.

`session_plan` (Rust, `crates/studio-core/src/context.rs`) is pure: it estimates tokens (about four characters per token plus framing, anchored on the newest assistant message's `usage.totalTokens` when present), compares them with the trigger `floor(min(window * 0.8, window - maxTokens - 500))`, and answers `none`, `prune` (old `read_file`, `read_dir`, `search_text` and `read_spill` results of 400 characters or more outside the newest 16% of the window) or `compact` (the largest span that leaves the newest 16% verbatim, cut only where a user message begins, so a tool call is never separated from its result). The host (`src/session/context.ts`) appends the events and asks the session's own model for the summary. It runs before each run (pressure, counting the new user message) and once after a provider reply that looks like a context overflow: compact, then retry with `agent.continue()` once; a second refusal is final. At most one summary per call, so a summary is never summarised again immediately. Limits come from the model (`contextWindow`, `maxTokens`); the Agent panel shows `Context ≈ used / window`. Not done: compaction inside a single huge turn (the pruner is the only help there), and choosing a cheaper summary model.

**Model failures and retries (Phase D, built 2026-12-19).** One call to the model is one attempt: pi-ai's provider retry defaults to zero attempts and pi-agent-core has no retry loop (both read in the source), and the host passes `maxRetries: 0` anyway. `src/llm/failure.ts` is the single mapper from a failed answer, plus the HTTP status and headers captured through the `onResponse` stream option, to one of `CONTEXT_WINDOW_EXCEEDED`, `RATE_LIMITED`, `SERVER_ERROR`, `AUTH`, `QUOTA`, `NETWORK`, `TIMEOUT`, `EMPTY_RESPONSE`, `ABORTED`, `BAD_REQUEST`, `UNKNOWN`. Text matching is delegated to pi-ai's `isContextOverflow` and `isRetryableAssistantError`; the host adds the status rules, the idle-watchdog and user-Stop distinction, and the empty-answer check. `retry_decision` (Rust, `crates/studio-core/src/retry.rs`, pure) answers retry or not and the delay: per-code caps (rate limit and server error 3, timeout 2, network 1, empty answer 1), exponential backoff from 1 s capped at 30 s, and a provider wait (`retry-after`, `retry-after-ms`) used as given; a provider wait above the cap is not waited for and the user is told. Overflow is not decided here: it goes to the compaction path (once). The host loop sits in `src/agent-workspace.ts` after `agent.prompt`: a failed attempt closes its turn with `turn/end error`, an ignorable `llm/retry {attempt, code, status?, delayMs}` event records why the next request exists, the wait ends at once when the user presses Stop, and the failed answer is trimmed from the in-memory history before `agent.continue()`. Failed, aborted and empty answers are logged as `assistant/attempt`, so they stay visible and never enter the model's history. The idle watchdog arms at the start of each model request and re-arms on every streamed update; silence for 60 s (a starting value, untuned) aborts the request and maps to `TIMEOUT`. A browser can read `retry-after` only if the provider lists it in `Access-Control-Expose-Headers`; when it does not, the backoff above applies.

**Agent features (Phase E, built 2026-12-19).** The system prompt is an ordered section list (`src/agent/prompt.ts`: role, tools, mode); the first two sections are identical in every mode so a provider can cache the head, and a resumed session keeps its first prompt and announces a mode change with a system message. Three tools talk to the user instead of the workspace (`src/agent/agent-tools.ts`) and never reach the dispatcher: `todo_write` (Plan and Code; replaces the whole list, at most 20 items and one `in_progress`; logged as an ignorable `todo/write` event, the newest one is the list, shown above the response and restored on reload), `exit_plan_mode` (Plan only; shows the Markdown plan and waits for Approve, Ask for changes with text, or Dismiss) and `ask_user_question` (all modes; up to 8 options, typed answer, or Skip). All three run one at a time and block the run on a panel (`src/agent/interaction.ts`); Stop closes the panel and a reload leaves the unanswered call as `TOOL_OUTCOME_UNKNOWN`. Approving a plan changes no permission: the dispatcher of a Plan run stays read-only, and the host only selects Code in the mode picker and pre-fills `Implement the approved plan.` after the run ends, so the user still sends the Code run.

**Not logged in format v1.** Streamed partial text (a reload mid-stream loses the prefix and closes the turn as `interrupted`), the request header, API keys and any authorization header. The recorder redacts the active API key from every event before it is written.

**Replay tests (Phase F, native and browser engine paths built 2026-12-19).** `crates/studio-core/tests/recordings/*.json` are session logs with their starting file tree and expected results; `cargo test` replays each one through the engine (validate, derive, repair after every possible cut, context plan at chosen points, final file tree). `replay-test.html` / `src/replay-test.ts` (`npm run test:replay`) runs the same recordings in headless Chrome through the WASM engine and the real `Workspace` commit path, plus the E3 patch and E5 search-index WASM exports. Feeding recorded model replies through the whole app's model transport remains a later extension. See `docs/HARNESS-REFERENCE-PLAN.md` Phase F.

**Storage.** IndexedDB database `studio-sessions`: store `sessions` (`id`, `workspaceId`, `createdAt`) and store `events` (key `[sessionId, seq]`). Each event is added with `add`, so a second tab writing the same session fails loudly instead of overwriting. Appends go through one serialized queue. If an append fails, the run is aborted: the agent does not keep running unlogged. One session is active per workspace, and the user starts a new one explicitly. IndexedDB can be evicted (see section 9), so a session is a convenience and not a backup.

**Versioning.** One integer, `SESSION_FORMAT_VERSION`. A log with a newer format is refused. Each future migration is exactly one `vN -> vN+1` step. A released format is never edited.

**One tab, one session.** A tab holds a Web Lock `studio-session:<id>` on the session it runs. A second tab on the same workspace finds the latest session locked and starts its own, so two tabs never write one log and repair can never close a turn that another tab is still running. A tab opening a session also repairs it, which is safe only because it holds that lock.

**Tool-call pairing.** A tool result answers the earliest unanswered tool call with the same id, in log order. Ids reused across turns still pair correctly.

**Code map.** Engine: `crates/studio-core/src/session.rs` (validate, derive, repair; JSON in, JSON out; exported as `session_validate`, `session_derive`, `session_repair`). Host: `src/session/db.ts` (IndexedDB), `recorder.ts` (serialized appends, redaction, failure latch), `pi-events.ts` (pi-agent-core events to log events), `open.ts` (open, repair, derive). Wiring: `src/agent-workspace.ts`. Shared fixtures `crates/studio-core/tests/fixtures/session/*.json` are read by both `cargo test` and the browser test, so the native and WASM builds cannot drift.

