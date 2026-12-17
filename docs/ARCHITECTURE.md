# Architecture: Browser-First + Serverless + Rust WASM + pi-ai

Status: ADOPTED 2026-12-17. Aligned with PRD V1.1 (`PWA-BYOK-Coding-Studio-PRD-V1.1.md`, governing ADR-001 in KB `pwa-byok-coding-studio`).
If this file and the PRD disagree, the PRD wins. Items marked UNVERIFIED have not been tested.

## 1. Decision

| Pillar | Meaning |
|---|---|
| Browser-first | All logic runs in the browser (static HTTPS PWA). |
| Serverless | No app-owned backend, proxy, database, account service or remote worker. Static hosting only. Provider APIs and the user's LM Studio are external services, not our backend. |
| Rust WASM | Pure computation only: diff, hash, patch parse/validate, search, path normalization, import-safety helpers. Runs in a dedicated Web Worker. |
| pi-ai | `@earendil-works/pi-ai` is the single LLM layer. `@earendil-works/pi-agent-core` is the evaluated agent loop (PRD AG-01). |

Pi CLI is not used. Not promised: native shell, Docker, native builds, background jobs after the tab closes.

## 2. Ownership rules (single source of truth)

- **TypeScript owns everything with authority:** UI, provider adapters, API keys, OPFS/IndexedDB, the tool dispatcher, permissions and approvals.
- **Rust owns computation only:** `(bytes/text, args) -> result`. It never touches network, storage or keys, and it cannot grant or bypass any permission. Patch handling means parse, validate and detect conflicts; the TypeScript dispatcher decides whether to write (PRD WA-05).
- **API keys are memory-only** (PRD BY-07, SC-03). They are never written to IndexedDB, OPFS, localStorage, service-worker caches, exports, or passed into WASM. An optional encrypted key store is out of scope until a separate threat review (PRD D10). A passphrase vault is NOT planned.
- **The agent never holds authority.** Every tool call goes through `beforeToolCall` and the dispatcher, which checks workspace, path, operation and revision. Prompts, repo files and tool output are untrusted data (SC-07).
- The Service Worker caches the app shell only. It never handles cross-origin traffic or credentials.

## 3. Runtime layout

```
Main thread (trusted app origin)           Web Worker (Rust WASM)              Isolated preview context
 UI: tree, editor, chat, diff, terminal     studio-wasm: diff / hash /          opaque sandbox or separate
 pi-ai + pi-agent-core (agent loop)         patch validate / search /           origin; no keys, no app storage
 tool dispatcher + policy + approvals       path normalize
 in-memory key adapter  --fetch-->  Provider APIs (OpenAI, Anthropic, Gemini, OpenRouter, LM Studio)
 workspace service --> OPFS (file blobs) + IndexedDB (manifest, sessions, event journal)
```

## 4. Target repository layout (PRD 5.3)

```
apps/web/            React + TypeScript PWA (current vanilla-JS pages are throwaway spikes)
packages/            pi-browser, workspace (VFS), policy, browser-tools, preview, contracts, ui
crates/              studio-core (pure logic), studio-wasm (wasm-bindgen facade), studio-contract (serde types)
tests/               fixtures, e2e, security
```
Current state: single crate `crates/studio-core` (grep only, not yet compiled), plus spike pages in the repo root.

## 5. Evidence status

| Item | Status | Evidence |
|---|---|---|
| pi-ai bundles for the browser (Vite) | VERIFIED | build passes, lazy provider chunks |
| Text streaming direct from browser: OpenAI, OpenRouter, Google, Anthropic, self-hosted OpenAI-compatible | VERIFIED (text only) | owner screenshots, "pong" replies. Not tool calling, not a release gate. |
| pi-agent-core in a real browser: tool-call loop + policy hook | VERIFIED against a scripted mock only | headless Chrome, 9/9 checks (`s1.html`, `scripts/mock-llm.mjs`) |
| Tool calling with real providers | UNVERIFIED | run `s1.html` with a key |
| PWA shell: manifest, icons, precache service worker | BUILT; install and offline UNVERIFIED | |
| Rust WASM compile, Worker call, parity with JS | VERIFIED | `wasm.html` 8/8, `bench.html` parity true; 14 native tests |
| VFS on OPFS: content-addressed blobs, atomic manifest commit, CAS conflicts, limits, snapshots, crash recovery, tamper detection (`src/vfs`) | VERIFIED in real Chrome | `vfs-test.html`: 58/58 on memory store and real OPFS; mutation-tested (deliberately broken checks are caught) |
| Tool dispatcher with one-time, argument- and revision-bound approvals; strict args; Rust regex search through the Worker (`src/tools`) | VERIFIED in real Chrome | same suite |
| ZIP import/export (`src/vfs/zip.ts`): atomic, zip-slip / symlink / encrypted / ZIP64 / CRC / zip-bomb / lying-header rejection, SHA-256 manifest verify, export exclusions | VERIFIED in real Chrome | `vfs-test.html` 25 hostile-archive cases, workspace untouched on every failure; mutation-tested |
| Two real tabs writing one OPFS workspace (`multitab.html`, `scripts/headless-multi.mjs`) | VERIFIED in real Chrome | 2 x 100 concurrent commits: 200/200 kept with Web Locks; with locks disabled 52 commits lost (negative control) |
| IndexedDB fallback, quota eviction, editor UI, preview isolation, local Git, optional WebContainer | NOT STARTED | |

### 5.1 Measured value of Rust WASM (headless Chrome, one machine, medians of 3; run-to-run noise about 40%, ordering stable)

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

Provider findings: self-hosted servers may allow only a few CORS headers, so the OpenAI SDK's `x-stainless-*` headers must be stripped; Origin allow-lists must include the PWA origin; keyless servers still need a placeholder `apiKey`; Bedrock and OAuth are Node-only (not supported).

## 6. Constraints that shape the design

- Custom endpoints (e.g. LM Studio at a user-typed URL) conflict with a strict production CSP `connect-src`. Built-in providers can be pre-approved; custom origins may need a separate static deployment or stay unavailable (PRD 6).
- Direct long-lived keys in a browser carry residual risk (XSS, extensions). Private pilot first; public release needs a provider-by-provider policy review (PRD D01).
- Code sent to a cloud model leaves the device; the UI must disclose this and exclude sensitive files by default (SC-10).

## 7. Open decisions (PRD section 14)

Code-execution sandbox (WebContainer / QuickJS / none for P0); OPFS + IndexedDB commit protocol; local Git via isomorphic-git; Monaco on mobile; public vs private release.

## 8. Feasibility gates (PRD 11.1) and delivery

| Gate | Topic | Status |
|---|---|---|
| S0 | Static hosting, offline shell, no backend traffic | partial (shell built, not verified) |
| S1 | Pi browser bundle and agent-core loop | mock PASS; real providers pending |
| S2 | Provider matrix with tool calls | pending |
| S3 | LM Studio real local endpoint | text path PASS on a remote self-hosted server; local-network policy untested |
| S4 | Rust WASM vs JS parity | diff + grep parity PASS; benchmarked (section 5.1); mobile and memory not tested |
| S5 | Storage: OPFS/IDB, crash journal, quota, ZIP, multi-tab | OPFS, crash recovery, limits, ZIP, real two-tab locking PASS; IDB fallback and eviction not done |
| S6 to S9 | Preview isolation, WebContainer, Git, release hardening | not started |

Phases: 0 feasibility, 1 local workspace and compute, 2 BYOK agent MVP, 3 quality, 4 experimental.
