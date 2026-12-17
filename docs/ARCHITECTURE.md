# Architecture: Browser-First + Serverless + Rust WASM + pi-ai

Status: ADOPTED 2026-12-17 (decision by project owner). Items marked UNVERIFIED have not been tested yet.

## 1. Decision

| Pillar | Meaning |
|---|---|
| Browser-first | All logic runs in the browser (PWA). The browser is the only runtime we own. |
| Serverless | No backend we operate. Static hosting only. The user's API key goes straight from the browser to the model provider. |
| Rust WASM | The deterministic "tool engine" (search, edit, diff, patch) is Rust compiled to WebAssembly, run in a Web Worker. |
| pi-ai | `@earendil-works/pi-ai` is the single LLM layer (providers, streaming, tool calls, reasoning levels). `pi-agent-core` is the candidate agent loop. |

Pi CLI is NOT used: it needs Node, a shell and a filesystem. We use the Pi libraries instead.

## 2. Verified facts (evidence)

- pi-ai 1.10.0 bundles with Vite for the browser; provider SDKs load as lazy chunks. VERIFIED.
- Real browser-direct streaming calls: OpenAI, OpenRouter, Google, Anthropic, a self-hosted OpenAI-compatible server. VERIFIED (all returned `pong`).
- Live model lists + model info fetched from each provider in the browser. VERIFIED.
- Provider quirks found:
  - Self-hosted servers may allow only a few CORS request headers; the OpenAI SDK adds `x-stainless-*` headers, which must be stripped (`headers: { 'x-stainless-lang': null, ... }`).
  - Self-hosted servers may have an Origin allow-list (e.g. `--allowed-origin`); the PWA's domain must be added.
  - Keyless servers still need a placeholder `apiKey`.
  - Bedrock and OAuth flows are Node-only; not supported.
- PWA shell (manifest, icons, precaching service worker that never touches cross-origin traffic): built, served correctly. Installability and offline behaviour in a real browser: UNVERIFIED.
- `pi-agent-core` depends only on pi-ai and pi-schema (npm metadata). Running it in the browser: UNVERIFIED.
- Rust toolchain on the dev machine: NOT INSTALLED yet.

## 3. Runtime layout

```
Main thread (UI)                      Web Worker "agent"                         Web Worker "tools"
 chat, file tree, editor  <--msg-->    pi-agent-core + pi-ai          <--msg-->   studio-core.wasm (Rust)
 key vault UI                          tool router                                 grep / glob / edit / diff / patch
 PWA shell (Service Worker)            streaming to UI                             (pure functions on strings/bytes)
                                              |
                                              v  fetch (user's key)
                                       Provider APIs (OpenAI, Anthropic, Google, OpenRouter, self-hosted)

Storage (JS side): OPFS = project files, IndexedDB = sessions + encrypted keys
```

Ownership rules (single source of truth):
- JS owns I/O: OPFS, IndexedDB, network, UI. Rust owns computation only.
- The Rust boundary is pure functions: `(text/bytes, args) -> result`. Rust never touches the network or storage. This keeps the WASM small, testable natively with `cargo test`, and easy to swap.
- API keys: encrypted with WebCrypto (AES-GCM, key derived from a user passphrase) in IndexedDB. Rust never sees keys. (Do not reimplement crypto in Rust; the browser's native WebCrypto is faster and audited.)

## 4. What goes in Rust vs JS

| Capability | Where | Why |
|---|---|---|
| Regex content search (grep) | Rust (`regex`) | Fast over many files; predictable semantics |
| Glob + ignore rules | Rust (`globset`) | Same engine for search and file listing |
| Exact/fuzzy text edit (str-replace with clear failure reasons) | Rust | Core of agent reliability; unit-testable |
| Unified diff + patch apply | Rust (`similar`) | Deterministic, testable |
| LLM calls, streaming, tool-call loop | JS (pi-ai, pi-agent-core) | Already verified; do not rewrite |
| Key encryption | JS (WebCrypto) | Native, audited |
| Filesystem, sessions | JS (OPFS, IndexedDB) | Browser APIs |
| Code execution sandbox | DECISION PENDING | See section 6 |
| Syntax-aware code map (tree-sitter) | LATER, optional | C dependency makes `wasm32-unknown-unknown` builds harder |

## 5. Repository layout (planned)

```
index.html, src/            PWA UI + agent worker (existing P0 page will be replaced)
crates/studio-core/         Rust crate (cdylib) -> wasm via wasm-bindgen
  src/lib.rs                exported functions
  tests/                    native cargo tests
sw.template.js, vite.config.mjs   PWA build (existing)
docs/ARCHITECTURE.md        this file
```

## 6. Open decisions

1. Code execution sandbox (agent needs to run code/tests). Options: QuickJS compiled to WASM (JS only, small, safe), WebContainer (Node + npm, needs cross-origin isolation and has licensing terms for commercial use), Pyodide (Python). Decide after the file-tool loop works.
2. Whether `pi-agent-core` runs cleanly in a Worker, or we write a small tool loop on top of pi-ai directly.
3. Git: `isomorphic-git` over OPFS vs a Rust implementation.

## 7. Risks

- API key lives in the browser: any XSS can steal it. Mitigation: strict CSP, no third-party scripts, encrypted at rest, clear UI warning.
- Provider CORS can change; each provider needs a periodic real-call check.
- WASM size and build complexity grow with Rust crates; keep the crate small and measure bundle size.
- No real shell: the agent's capabilities are limited to the tools we provide.

## 8. Roadmap

| Phase | Deliverable | Done when |
|---|---|---|
| P0 | pi-ai in browser, 5 providers, PWA shell | DONE (except real-device PWA install check) |
| P1 | Key vault (WebCrypto) + sessions (IndexedDB) + chat UI | Reload keeps keys (after unlock) and chat history |
| P2 | Rust `studio-core` (grep, glob, edit, diff, patch) + OPFS project + agent tool loop in a Worker | Agent edits a file in OPFS using Rust tools, proven by test |
| P3 | Execution sandbox + git | Agent runs code and commits in-browser |
| P4 | Polish: offline, install, error UX, docs | Installed PWA works offline for non-LLM features |
