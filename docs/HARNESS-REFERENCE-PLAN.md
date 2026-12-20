# Harness Reference Plan: our own engine in Rust WASM, with DeepSeek Harness as a design reference

Status: PROPOSED 2026-12-19. Nothing in this file is implemented. It does not change the verified phase estimates in `task.md`.
If this file and the PRD or `docs/ARCHITECTURE.md` disagree, those win. One known tension with PRD 5.1 is listed in section 8.

## 1. Decision

**Owner direction (2026-12-19): we can always build our own engine in Rust WASM.** The project does not depend on another team's agent runtime. Other harnesses are references to learn from.

What that means in this plan:

- **Own engine.** The agent engine (session log, context derivation, compaction, tool pipeline rules, patch, search, loop state machine) is written in-house as Rust crates compiled to WASM. Section 6 defines it.
- **DeepSeek Harness (DSH) is a reference, not a dependency.** It cannot be this project's runtime anyway: every documented way to start it launches a local Node process, and this project is a browser-first, serverless PWA. Its design documents are useful because DSH uses the same LLM layer (pi-ai) and has already designed what this project still lacks. This plan borrows **design ideas only**. No DSH code, package or the Cordis framework is adopted.
- **Authority does not move.** The engine is computation and decisions about state. TypeScript keeps everything with authority: network, API keys, storage, approvals (`docs/ARCHITECTURE.md` section 2). The engine can never grant a permission.
- **Measurements stay honest.** Every engine component is benchmarked against a JavaScript baseline and the result is recorded, including when Rust is slower. A measurement informs the design (for example, keep state inside WASM). It is no longer the only reason to choose Rust: ownership, one deterministic core and native tests are reasons too.

## 2. Source and how far to trust it

- Repository: `github.com/deepseek-ai/deepseek-harness`, default branch `master`, MIT, TypeScript. Read on 2026-12-19.
- Its README says "developer preview" with compatibility-breaking changes expected. `SAFETY.md` says it has had no security audit.
- This plan is based on its design docs (`docs/architecture.md`, `docs/glossary.md`, `docs/agent-lifecycle.md`, `docs/tool-execution-pipeline.md`, `docs/testing.md`, and `docs/subsystems/` pages for tools, approval, permission-presets, session, compaction, spill, token-meter, system-prompt, llm-streaming, subagent, agent-team, mcp, skills, goal, plan, todo, user-questions) and a few package READMEs. The source code was not read and nothing was run.
- Numbers quoted from DSH (for example compaction ratios) are its defaults, not measured values for this project. Treat each as a starting point to test.
- MIT allows reuse with the licence notice. The plan still avoids copying code, so no notice is needed. If a later change copies any DSH text or code, add the notice then.

## 3. What this project has today

| Area | Current state | Evidence |
|---|---|---|
| Agent loop | `pi-agent-core` `Agent` with a `beforeToolCall` hook. Each submission starts a fresh run. | `src/agent-workspace.ts` |
| Tools | Seven tools: `read_dir`, `read_file`, `search_text`, `write_file`, `delete_file`, `move_file`, `propose_patch`. | `src/tools/agent-adapter.ts` |
| Authority | Dispatcher checks workspace, path, operation and revision. Ask and Plan get read tools only, and the dispatcher also rejects mutations in those modes. | `src/tools/dispatcher.ts` |
| Approvals | One-time, bound to argument hash, workspace, revision and expiry. Only host code can grant. | `src/tools/approvals.ts` |
| Storage | OPFS content-addressed blobs, atomic manifest commit, revisions, checkpoints, Web Locks. | `src/vfs` |
| Keys | Saved encrypted on the device (non-extractable AES-GCM key, no passphrase); see `docs/ARCHITECTURE.md` section 2. | `docs/ARCHITECTURE.md` section 2 |
| Rust WASM | `grep` and `diff_lines` in a Worker. Only large-file diff clearly beats JavaScript. | `docs/ARCHITECTURE.md` section 5.2 |
| Missing | Session journal, resume after reload, context compaction, token accounting, large-result handling, retry policy, todo/plan-review/question tools, subagents, MCP. | `task.md` "Later" |

The approval model here is already stricter than DSH's. DSH binds a grant to a call id and deliberately omits the arguments from the request; this project binds to the argument hash and the workspace revision. **Keep the existing binding.**

## 4. Ideas to borrow, mapped to this project

Each row names the DSH idea, where it is described, and what it would mean here.

### 4.1 Session log (foundation for most other items)

| DSH idea (source) | Meaning here |
|---|---|
| Append-only log; entry `{type, seq, time, data, ignorable?}`, contiguous `seq`, JSON-only data (`subsystems/session.md`) | One IndexedDB object store per session, keyed by `seq`. `ARCHITECTURE.md` section 3 already reserves IndexedDB for "sessions, event journal". |
| "Model-visible means logged": the request history is derived from the log, never kept beside it (`architecture.md`) | A pure `deriveMessages(events)` function feeds pi-agent-core. The UI transcript is another pure fold over the same events. |
| `request/header` logs call configuration and tool schemas (`session.md`) | Every provider request can be explained from the log. Never log the API key or auth headers. |
| Failed attempts are logged as `assistant/attempt` and never enter model history (`agent-lifecycle.md`) | Retries stay visible to the user without polluting context. |
| Turn end reasons `completed, aborted, blocked, error, max-tokens, interrupted` (`session.md`) | One closed union shown in the UI and used by tests. |
| Resume repair: an orphaned turn is closed as `interrupted`; a missing tool result becomes `TOOL_OUTCOME_UNKNOWN` (`session.md`) | After a reload or crash the session reopens in a consistent state. A pending approval is never revived (existing rule: approvals belong to the current run). |
| Unknown event type without `ignorable` means refuse to open; one integer format version; migrations only `vN -> vN+1`; old data never rewritten (`session.md`, `session-format-status.md`) | Start with `SESSION_FORMAT_VERSION = 1` from the first release so later changes have a migration path. |
| Fork by cut point, source untouched (`session.md`) | "Retry from this message" creates a new session that inherits events up to the cut. Pair it with the existing workspace checkpoint so files and conversation agree. |

### 4.2 Tool pipeline

| DSH idea (source) | Meaning here |
|---|---|
| Ordered stages: log call, freeze arguments, policy, ask, deny-only guards, wrappers, body, post-process, finalize size, log result (`tool-execution-pipeline.md`) | The dispatcher already does policy and ask. Add the log steps, the argument freeze and a single finalize stage. Keep the order fixed in one function. |
| No argument rewriting after the call is logged and shown (`tool-execution-pipeline.md`) | Matches the current argument-hash binding. State it as a rule. |
| Guards can only deny or abstain, so ordering cannot re-grant (`tools.md`) | Any future hook in the dispatcher follows this rule. |
| Errors are results `{name, code}`; a throw becomes an error result and the turn continues; the user-facing reason stays out of model content (`tools.md`) | Unify today's codes (`REJECTED`, `NOT_GRANTED`, `CANCELLED`, `PREVIEW_FAILED`, approval codes) into one documented list. Add `UNKNOWN_TOOL`, `INVALID_ARGS`, `TOOL_TIMEOUT`, `ABORTED`, `TOOL_OUTCOME_UNKNOWN`. |
| Tool set frozen per step (`tools.md`) | A mode switch (Ask, Plan, Code) takes effect at the next step, never in the middle of one. |
| `isConcurrencySafe(args)`: only explicit `true` runs in parallel; others are ordering barriers (`tools.md`) | Read tools may run in parallel. Every mutating tool is exclusive. |
| Host-only fields never reach the model: explicit schema allowlist (`tools.md`) | Keep labels, renderers and limits out of the provider request. |
| Per-tool size bound in `finalizeContent`, plus spill: replace an oversized result with head, tail and a locator (`tools.md`, `subsystems/spill.md`) | Store the full result as an OPFS blob outside the workspace tree. The model gets a preview and can page through it with `read_file`-style offsets. Best effort: if the save fails, keep the result inline. |
| Approval audit pair `approval/asked` and `approval/decided`; outcomes fail closed (`subsystems/approval.md`) | Log both events with the request id, tool, argument hash and revision. Log the decision, never a reusable token. |
| Approval policy `ask` or `never` stored in the log (`approval.md`) | Useful later for a read-only "headless" run. Not needed for the first slice. |

### 4.3 Context management

| DSH idea (source) | Meaning here |
|---|---|
| Token meter anchored on the provider's last usage figure, estimating only the delta (`subsystems/token-meter.md`) | Show "context used" in the Agent panel. Works with any provider that returns usage; falls back to a full estimate. |
| Prune tool results first, deterministically, before any summary (`subsystems/compaction.md`) | Often avoids a model call. Old `read_file` output is the obvious target, since the file can be read again. |
| Pressure trigger before each step and overflow recovery after a failed request (`compaction.md`) | Two entry points, one implementation. |
| Trigger `floor(min(W*0.8, W-O-B))`, keep the newest 16% verbatim (compaction-basic README) | Starting values only. BYOK models differ widely in window size, so the values must be per model. |
| Summarise the oldest balanced span; keep tool call and result pairs together; exclude the first system message (`compaction.md`) | Required for provider correctness: an orphaned tool result is a request error. |
| Summary is a user message that replaces the span through `surfaceOp: replace`; the log is never rewritten (`session.md`, `compaction.md`) | The user can still scroll the full history. Only the derived model context shrinks. |
| `compaction/start`, `summary`, `end` bracket; a missing `end` is a detectable orphan (`compaction.md`) | Reload-safe. |
| Model switch: measure history against the destination model before committing input (`compaction.md`) | Matters for BYOK, where users move between a large-window and a small-window model. |

### 4.4 LLM layer

| DSH idea (source) | Meaning here |
|---|---|
| One failure shape `LlmFailure {message, code, status?, providerRetryAfterMs?, requestId?}`; consumers route on the code, never on provider text (`subsystems/llm-streaming.md`) | Map pi-ai errors once, in one place. Codes needed first: `CONTEXT_WINDOW_EXCEEDED`, `EMPTY_RESPONSE`, `TIMEOUT`, `ABORTED`, auth, rate limit, network. |
| One adapter call is one provider attempt; retry policy lives outside the adapter (`llm-streaming.md`) | Turn off hidden library retries where pi-ai allows it. One visible retry policy with a cap, backoff and `retry-after`. |
| Idle watchdog on the stream (`llm-streaming.md`) | A stalled stream ends as `TIMEOUT` rather than hanging the run. DSH defaults to 5 minutes; choose a value by testing. |
| Custom provider profile: id, base URL, protocol, model list, compat switches such as `maxTokensField` (`docs/user/guide/providers.md`) | A cleaner form of today's "self-hosted OpenAI-compatible" option. Constrained by CSP `connect-src` (`ARCHITECTURE.md` section 6). |
| Credential resolved per request, never cached (`subsystems/credentials.md`) | Compatible with the encrypted key store. DSH's file-based key storage is **not** adopted. |
| Opaque per-adapter replay envelope for reasoning signatures (`llm-streaming.md`) | Needed before reasoning models are used across provider switches. |

### 4.5 Agent features

| DSH idea (source) | Meaning here |
|---|---|
| Todo: one tool replaces the whole list; event `todo/write` (`subsystems/todo.md`) | Small, visible progress for multi-file work. No ids, last write wins. |
| Plan exit: the model submits a markdown plan; the user approves, asks for revision or dismisses (`subsystems/plan.md`) | Plan mode exists here. This adds a reviewed handover from Plan to Code. DSH's plan mode is guidance only; here the dispatcher keeps enforcing read-only. |
| `ask_user_question` with options; a timed variant lets the run continue (`subsystems/user-questions.md`) | Start with the blocking form only. |
| System prompt as ordered sections; changes append rather than rewrite the head, to keep the provider cache (`subsystems/system-prompt.md`) | Replace the single template string in `agent-workspace.ts` with a small ordered section list. |
| Skills: catalog of name and description only, body loaded on demand (`subsystems/skills.md`) | Optional. Skills would be files inside the workspace, read through the dispatcher like any other file. |

### 4.6 Later, behind separate decisions

| DSH idea (source) | Meaning here | Gate |
|---|---|---|
| In-process subagents, `spawn` (fresh) and `fork` (inherits completed turns); result returned as a notice distinct from user messages; shared slot pool and depth cap (`subsystems/subagent.md`) | A read-only child for search and exploration that returns a summary, keeping the parent's context small. | Session log and compaction first. Each child costs the user's own API budget, so it needs a visible cap. |
| Task board with compare-and-set on `revision` (`subsystems/agent-team.md`) | Only if several agents ever write. | Not planned. |
| MCP over Streamable HTTP; tools named `mcp__<server>__<tool>`; on-demand loading through one `load_tools` tool (`subsystems/mcp.md`) | The only MCP transport a browser can use. | Needs a CSP and security decision: each server is a new `connect-src` origin and must allow the PWA origin by CORS. Stdio servers are impossible here. |
| Goal state machine with a round cap (`subsystems/goal.md`) | Long unattended runs. | Conflicts with "no background jobs after the tab closes". Not planned. |

### 4.7 Patterns worth copying without the framework

- Registries whose `register()` returns a disposer (tools, prompt sections).
- A `next()`-style chain for exactly three seams: provider stream, tool call, prompt assembly.
- Narrow host interfaces with one implementation each: `SessionStore` (IndexedDB), `SpillStore` (OPFS), provider transport (pi-ai).

These live in the TypeScript host. The logic behind them lives in the engine (section 6). They follow the project rule of no speculative abstraction: add each interface only when its phase starts.

## 5. Not adopted

| Item | Reason |
|---|---|
| DSH as a dependency or runtime | Needs a local Node process. No browser-only mode is documented. |
| Cordis plugin framework, hot reload, plugin market | Solves third-party extension, which this project does not offer. Large surface for no current need. |
| Shell, PTY, subprocess, OS sandbox, worktrees, SSH, exec host | No OS access in a browser. Not promised by the PRD. |
| Stdio MCP, external subagent backends | Need local processes. |
| Credentials file and environment fallback | Conflicts with the rule that keys live only in the encrypted key store and the page. |
| `danger-full-access` preset and `never` approval for writes | Conflicts with "the agent never holds authority". |
| Approval bound to call id only | Weaker than the existing argument and revision binding. |
| Scheduled tasks, IM, webhooks, computer use, liveshare | Out of scope. |

## 6. Our own engine in Rust WASM

### 6.1 Shape: a deterministic core with no I/O

The engine is a state machine. The TypeScript host sends it **inputs** (a user message, a stream chunk, a tool result, an approval decision, a file's bytes). The engine returns **effects** for the host to perform (persist these events, send this provider request, ask the user for approval, run this tool, show this state). The engine never performs an effect itself.

```
TypeScript host (authority and I/O)                 Rust WASM engine (in the Worker)
 UI, provider calls through pi-ai, API keys   --->   session log state, derived context,
 IndexedDB and OPFS, dispatcher and approvals <---   compaction plan, tool pipeline rules,
 runs every effect the engine asks for               patch and diff, search index, loop state
```

Why this shape:

- **It keeps the ownership rule.** `(input, state) -> (effects, state)` is computation. Network, storage, keys and the decision to write stay in TypeScript. An approval is still granted only by host code and still consumed by `ApprovalStore` against the argument hash and revision.
- **It avoids the cost that made Rust lose before.** SHA-256 and grep were slower in WASM because large data crossed the Worker and WASM boundary on every call (`ARCHITECTURE.md` section 5.2). With the session state and the search index kept inside the engine, only small events and results cross.
- **One core, tested natively.** Engine logic runs under `cargo test` with no browser. A recorded session can be replayed through the engine in milliseconds (section 7, Phase F).
- **It is ours.** Behaviour does not shift when a third-party runtime changes, and the same core could later run outside a browser without a rewrite.

Costs, stated plainly:

- Two languages, and a boundary that needs a typed contract kept in step on both sides.
- A larger WASM download. The size of each release must be recorded.
- Harder debugging than plain TypeScript.
- More code to own than calling a library. `pi-agent-core` runs the loop today; moving loop decisions into the engine is real work (see E6 and section 8).

### 6.2 Crates

This follows the target layout already in `ARCHITECTURE.md` section 4.

| Crate | Role |
|---|---|
| `studio-contract` | Shared serde types for engine inputs/results (currently the compiler contract). TypeScript types are not generated yet. |
| `studio-core` | Pure logic, no `wasm-bindgen`: session, context, retry, diff, patch, grep, search index. Built. |
| `studio-wasm` | Thin `wasm-bindgen` facade over `studio-core`; WASM output keeps the `studio_core` filename for the host. Built. |
| `studio-compiler` | Independent Oxc-based TypeScript/JSX compiler (E8); built and measured, not yet wired into preview bundling. |

### 6.3 Engine components

| ID | Component | In the engine | Stays in the TypeScript host | Used by phase |
|---|---|---|---|---|
| E1 | Session core | Event schema, `seq` and type validation, derive model messages, turn and step bookkeeping, resume repair, format version and migrations | Reading and writing IndexedDB | A |
| E2 | Tool rules | Argument validation against the tool schema, parallel or exclusive classification, error code taxonomy, result size bound and head-and-tail preview | Running the tool, the dispatcher's authority checks, approvals, saving spilled results to OPFS | B |
| E3 | Patch and diff | Line diff (exists), patch parse, validate, in-memory apply, conflict detection (PRD WA-05) | Committing to the workspace | B |
| E4 | Context | Token estimate, tool-result pruning, compaction trigger, span selection that keeps call and result pairs together, replace operation | Calling the model for the summary | C |
| E5 | Search index | Index built once per revision and kept inside WASM; regex and literal queries | Feeding file bytes on revision change | independent |
| E6 | Loop state machine | Turn and step transitions, stop reasons, retry decision from a failure code, what is owed next | Provider streaming through pi-ai, timers, abort signals | D |
| E7 | Secret scan | Pattern set over export files in one pass | Choosing what to export | when the scan is scheduled |
| E8 | Project compiler | TypeScript and JSX transform for the preview, replacing esbuild-wasm (13.9 MB) | Vue SFC compilation, runtime injection, the sandbox | last |

Notes:

- "Our own engine" means our own crates and our own behaviour. It does not mean rewriting solved problems from nothing. E5 uses the `regex` crate as today, and E8 would build on an existing Rust parser crate. A third-party crate compiled into our engine is still our build and our contract.
- pi-ai stays the provider layer. Provider calls need browser `fetch` and the in-memory key, which the engine must not hold.
- E8 has a cheaper first step that needs no Rust: take the esbuild wasm out of the service-worker precache and cache it on first use. Do that first and measure. Status 2026-12-19: done (`vite.config.mjs` excludes it, `sw.template.js` caches it on first fetch, `scripts/m3-offline.mjs` verifies 0 precached then cached on first use). Status 2026-12-19: independent Rust prototype added in `crates/studio-compiler` using Oxc parser/transformer/codegen: TypeScript strip, automatic JSX runtime, development JSX source, path/input/syntax errors; 6 native tests pass; WASM build measured 2.4 MB raw / 863 KB gzip versus esbuild wasm 14 MB raw / 3.8 MB gzip. Vue SFC compilation, module bundling/loader integration and replacing esbuild in the preview are not done yet.
- Status 2026-12-19: E3 (`src/patch.rs`) and E5 (`src/search.rs`) are built in `studio-core` and exposed through `studio-wasm`; `npm run test:replay` verifies both exports in Chrome, and `cargo test` covers patch conflict/path/EOL/new-delete cases and search index limits/revision/filter cases. Status 2026-12-20: E8 independent compiler crate is built and tested natively/WASM (`npm run test:compiler`), still not wired into the preview bundler.

### 6.4 Rules for every engine component

1. **Parity or specification tests first.** Where a JavaScript implementation exists (diff, grep), results must match byte for byte on fixtures, including Unicode and CRLF. Where none exists, the component has native tests written from this plan's acceptance examples.
2. **Measure and record.** Benchmark against a JavaScript baseline in `bench.html`, median of at least 5 runs, end to end including the boundary. Add the row to `ARCHITECTURE.md` section 5.2 whichever side wins.
3. **If Rust is slower on a hot path, change the design, not the report.** The usual fix is to keep the data inside the engine. If it stays slower, the row says so and gives the reason the component remains in the engine.
4. **No main-thread work.** The engine runs in the Worker. A call that blocks longer than 50 ms is a defect.
5. **State the download size** added by each component.
6. **No authority.** No storage, network, keys or permission decisions inside the engine, and no way for an input to make the engine claim an approval was granted.

### 6.5 Order

1. E3 patch, alongside the existing diff: small, self-contained, already named in the PRD.
2. E1 session core with Phase A: everything else depends on it.
3. E2, E4, E6 with their phases.
4. E5 search index, any time: independent of the session work.
5. E8 last, after its cheap first step has been measured.

## 7. Phased plan

Each phase is one reviewable change set with its own tests. A phase starts only when the one before it is verified. Engine logic is tested natively with `cargo test`; the acceptance checks below run in headless Chrome with the scripted mock (`scripts/mock-llm.mjs`), following the existing practice. Each phase names its engine component from section 6.3 and its host part.

### Phase A: Session event log
**Status: built 2026-12-19.** Deviations from the plan below, all deliberate:
- No `crates/studio-contract` yet. `session.rs` lives in `studio-core`; the contract is `src/session/types.ts` plus shared fixture JSON read by `cargo test` and the browser test. Split the crate when a second engine component needs the types.
- No `request/header` event and no "request rebuilt from the log equals the sent request" check. The weaker check is that the history the agent resumes with is exactly `derive(log)`.
- Partial streamed text is not stored. A reload mid-stream loses the prefix and closes the turn as `interrupted`.
- The engine is three pure functions, not a stateful object, because `WasmTools` is created per run.
- Messages are opaque JSON because pi-ai message shapes change between releases.
- The UI shows only the latest exchange; the whole log is stored and drives the model's history. A history browser is later work.
- The "no API key in the log" guarantee is enforced by redaction in the recorder and unit-tested there; the OpenAI path was not run end to end here.
- **Engine (E1):** event schema and validation, `deriveMessages()`, resume repair, format version 1.
- **Host:** `SessionStore` on IndexedDB; writing the events the engine emits; rendering from the engine's derived state.
- **Build:** event types `turn/start|end`, `step/start|end`, `user/message`, `assistant/message`, `assistant/attempt`, `tool/call`, `tool/result`, `request/header`, `approval/asked`, `approval/decided`.
- **Touches:** `crates/studio-core`, new `crates/studio-contract`; new `src/session/`; `src/agent-workspace.ts`.
- **Accept:**
  - Reload in the middle of a streamed answer: the session reopens, the turn shows `interrupted`, and a new message continues with the earlier context.
  - Reload while a tool is running: the tool shows `TOOL_OUTCOME_UNKNOWN`, the workspace revision is unchanged, and no approval is pending.
  - A session with an unknown non-ignorable event type refuses to open with a clear message.
  - The log contains no API key and no auth header (searched in the test).
  - A provider request rebuilt from the log equals the request that was sent.
- **Risk:** IndexedDB eviction on iOS. Sessions are convenience, not backup; say so in the UI.

### Phase B: Tool pipeline hardening
**Status: built 2026-12-19.** Deviations from the plan below, all deliberate:
- **No new Rust.** Size bounding, head-and-tail and window slicing are small string operations; moving 100 KB of text across the Worker boundary costs more than doing them in TypeScript (the finding in `ARCHITECTURE.md` section 5.2), so they live in `src/tools/result-bound.ts`. Argument validation stays in the dispatcher's strict `parseArgs` and the pi schemas, the single source of truth; a second validator in the engine would duplicate it. Parallel or exclusive classification is a field on each tool (`executionMode`).
- **E3 patch parse is not built.** It depends on open decision 3 (whole-file `put` or hunk patches), which changes token cost and the review UI. The existing `propose_patch` stays.
- **No "frozen per-step tool set" code.** The tool set and mode are fixed per run and the mode picker is disabled during a run, so the property holds by construction; `tools-test` checks the execution modes and `headless-agent --tools` the ordering.
- **Locator.** `read_file` uses `nextOffset` into the file itself (no spill needed for a workspace file); only other oversized results are spilled and read with `read_spill`.
- **Spill GC** is `SpillStore.purge(sessionId)`; nothing calls it yet because no UI deletes a session.
- The approvals code is unchanged; its existing tests pass.
- **Engine (E2, E3):** argument validation, parallel or exclusive classification, unified error codes, result size bound and preview, patch parse and validate.
- **Host:** fixed stage order in one function; argument freeze; frozen per-step tool set; `SpillStore` on OPFS; running tools; approvals unchanged.
- **Touches:** `crates/studio-core`; `src/tools/dispatcher.ts`, `src/tools/agent-adapter.ts`, `src/tools/approvals.ts` (audit events only).
- **Accept:**
  - A tool that throws produces an error result and the turn continues.
  - A mode switch during a step does not change that step's tools.
  - A `read_file` result above the bound returns head, tail and a locator; the full text is readable by offset; a failed spill save leaves the result inline.
  - Two read calls in one step run concurrently; a write call between them forces ordering.
  - Existing approval tests (replay, stale revision, changed arguments, wrong workspace) still pass unchanged.
- **Risk:** spill blobs need garbage collection tied to session deletion.

### Phase C: Context management
**Status: built 2026-12-19.** Deviations from the plan below, all deliberate:
- The "lock bracket" is the `compaction/start` and `compaction/end` pair (no `summary` event in between: the summary text is carried by `end`).
- Pressure is checked before each run, not before each step inside a run. Growth inside one run is handled by the overflow path (compact, retry once).
- Spans are cut only where a user message begins. A single very long turn cannot be compacted; pruning old tool output is the only relief there.
- At most one summary per check. If one summary does not bring the history under the trigger, the next request compacts again.
- Overflow detection is a text match on the provider error (`isContextOverflow`); Phase D replaces it with the failure-code mapper.
- The summary uses the session's current model (open decision 2, recommended default). Per-model limits come from pi-ai's model record; the mock's window can be shrunk with `?mockWindow=` and `?mockMaxTokens=` for tests.
- The token meter is an estimate (four characters per token) anchored on provider usage when the message carries it. The mock reports no usage, so the anchored path is covered only by `cargo test`.
- Not measured: engine cost of `session_plan` on long logs, and the added WASM size (the module is now 1,032,138 bytes, no earlier figure was recorded). The boundary cost of passing the whole log per call is the thing to watch.
- **Engine (E4):** token meter; tool-result pruner; pressure and overflow triggers; span selection; `replace` surface operation; lock bracket.
- **Host:** the summary model call; per-model limits from the provider profile; the context indicator in the Agent panel.
- **Accept:**
  - With a mock that reports a small window, a long session compacts before the request that would overflow, and the next request succeeds.
  - A mock `CONTEXT_WINDOW_EXCEEDED` error triggers one recovery and one retry, then stops.
  - No derived request ever contains a tool result without its call.
  - The full transcript is still visible after compaction.
  - A reload between `compaction/start` and `end` reopens cleanly.
- **Risk:** summary quality depends on the user's model. Pruning first reduces how often a summary is needed.

### Phase D: LLM failure and retry policy
**Status: built 2026-12-19.** Deviations from the plan below, all deliberate:
- **E6 is only the retry decision** (`retry_decision`). Turn and step transitions and stop reasons stay with pi-agent-core and the session logger; moving them into the engine is open decision 7 and nothing in this phase needed it.
- **"Confirm pi-ai does not retry"** was done by reading the source: provider retry defaults to zero attempts, pi-agent-core has no retry loop. The host still passes `maxRetries: 0`.
- **Mapper**: pi-ai's overflow and retryable-error pattern functions are reused instead of copying their regular expressions.
- **Retry events**: one ignorable `llm/retry` event per retry; the failed answer is the preceding `assistant/attempt`. Each failed attempt closes its own turn (`turn/end error`), so a run with retries shows several turns.
- **Custom provider profile is not built.** It depends on open decision 4 (a relaxed CSP `connect-src`).
- The 60 s idle watchdog and the per-code retry caps are starting values, not tuned against real providers.
- Real providers may not expose `retry-after` to browser scripts (CORS); then only the backoff is used. The mock exposes it.
- The OpenAI path was not exercised end to end.
- **Engine (E6):** turn and step transitions, stop reasons, the retry decision for a given failure code and attempt count.
- **Host:** one mapper from pi-ai errors to failure codes; timers for backoff, `retry-after` and the idle watchdog; custom provider profile.
- **Accept:** mock returns 429 with `retry-after`, 500, a stalled stream and an empty response; each maps to the expected code, retries the expected number of times, logs each attempt, and Stop cancels a pending retry at once.
- **Risk:** pi-ai may retry internally. Confirm in its source before relying on "one call is one attempt".

### Phase E: Agent features
**Status: built 2026-12-19.** Deviations from the plan below, all deliberate:
- **No engine code.** The task list is an ignorable `todo/write` event read by a small host function, so older readers skip it and the format number does not change. The plan-exit handover and the question are blocking host tools; nothing here is a computation worth moving to Rust.
- `exit_plan_mode` ends the run on approval. Approval selects Code mode and pre-fills a prompt for the user; it does not start a Code run by itself, so each write still goes through the normal per-change review.
- A revision request without text counts as a dismissal. There is no timed question variant, as the plan said.
- Approval and answers are not logged as `approval/*` events (those record dispatcher approvals); they are the tool results of the logged calls.
- The prompt sections are three, not a registry: no `register()` disposer was added because nothing else registers sections yet.
- Skills (the optional row in section 4.5) were not built.
- **Build:** ordered system-prompt sections; `todo` tool; plan-exit review; blocking `ask_user_question`.
- **Accept:** each feature has a mock-driven browser test; Plan mode still rejects every write at the dispatcher, including after an approved plan until the mode is Code.

### Phase F: Replay tests
- **Build:** a recorded session file is both the input (user messages and model replay) and the expected output; mutating scenarios also compare the resulting workspace tree. The same recording runs twice: natively through the engine with `cargo test`, and in headless Chrome through the whole app.
- **Accept:** at least the two-file patch scenario and one compaction scenario run without a network or key, and a deliberately introduced regression turns the test red.
- **Note:** this can start as soon as Phase A exists and then grows with each phase.
- **Status (2026-12-19): minimal native version built; browser engine replay added.** `crates/studio-core/tests/replay.rs` replays every file in `crates/studio-core/tests/recordings/` through the engine under `cargo test`, with no network and no key. Recordings: `two-file-patch` (one approved patch that rewrites two files) and `compaction` (an old read result is pruned, then everything before the newest request is compacted). Each recording holds the session log as the host writes it, the starting file tree and the expected result. `replay-test.html` / `src/replay-test.ts` (`npm run test:replay`) repeats both in headless Chrome through the WASM engine and the real Workspace commit path, plus E3/E5 exports.
- **Verified red:** three deliberate engine regressions each failed the replay (prune threshold raised, summary prefix changed, repair that stopped answering interrupted tool calls) and the restored engine passes.
- **Not built yet:** feeding recorded model replies through the whole app's model transport so the host writes the log; the browser replay above covers the engine and Workspace paths, not model transport. The recordings remain static files assembled in the shape of host logs; the app now has Export log for future recordings.

### Phase G (separate decisions): read-only subagent, MCP over HTTP
- Not scheduled. Each needs its own decision record covering cost limits, CSP and the security boundary.

### How this fits `task.md`
Phases A to F are the content of "Phase 2 BYOK agent MVP" plus the "session journal" and "split crates per PRD" items under "Later". They do not replace the current "Next" list (Safari compatibility, remaining providers, PWA installation, editor integration). The search index (E5) and the compiler work (E8) are independent of the session phases and can run in parallel because they touch different files.

## 8. Open decisions for the owner

1. **Session storage scope.** Keep sessions per workspace (deleted with it) or global? Recommendation: per workspace.
2. **Summary model.** Summarise with the session's current model, or let the user pick a cheaper one? Recommendation: current model first; DSH summarises with the model that produced the latest assistant message.
3. **Edit format.** Keep whole-file `put`, or add a hunk-based patch (E3)? This changes token cost and the review UI.
4. **Custom providers and CSP.** Accept a relaxed `connect-src` for user-typed endpoints, or keep them to a separate deployment (`ARCHITECTURE.md` section 6)? This also decides whether MCP over HTTP is possible.
5. **Subagents.** Worth the extra API cost for users on their own keys?
6. **PRD 5.1 wording.** The PRD says "prefer JS when smaller or faster". The owner direction in section 1 allows an engine component to be Rust for ownership reasons even when JavaScript measures faster. The PRD governs, so it needs an amendment recording this direction; until then this plan is a proposal.
7. **`pi-agent-core`.** `ARCHITECTURE.md` names it as the evaluated agent loop (PRD AG-01). With E6 the engine decides turn and step transitions. Options: keep `pi-agent-core` driving the loop and let the engine own the log and context only, or have the host drive pi-ai directly from engine effects. Recommendation: keep `pi-agent-core` through Phases A to C and decide at Phase D with real experience of the boundary.

## 9. Verification status of this document

- DSH facts: read from its docs on 2026-12-19 by two research passes; not cross-checked against its source code. Items its docs did not state are left out, not guessed.
- Project facts: read from the repository on 2026-12-19; implementation and verification status updated 2026-12-20.
- Phases A-F are implemented across the Cargo workspace (`studio-contract`, pure `studio-core`, thin `studio-wasm`, independent `studio-compiler`). `cargo test --workspace` passes 108 tests; browser replay (`npm run test:replay`) passes 3/3; Chrome, real Safari 27.2 and Firefox 159 pass tools 34/34, session 26/26, VFS 162/162 and replay 3/3.
- E3 patch and E5 search index are exposed through `studio-wasm` and verified in Chrome. E8 has an independent Oxc-based compiler crate with 6 native tests and a 2.4 MB raw / 863 KB gzip WASM build loaded in Node; it is not yet wired into preview bundling, and Vue SFC/bundler replacement remains open.
- The esbuild wasm is lazy-cached on first preview use rather than precached (`scripts/m3-offline.mjs` verifies 0 precached, cached on first use, offline reload).
- Real-key OpenAI/Anthropic/OpenRouter runs remain blocked by absent credentials; real iPhone hardware/iOS Simulator remains unverified (WebKit iPhone 15 profile passes).
- The claim that keeping state inside the engine avoids the boundary cost remains a design expectation unless measured; section 6 measurements now include E3/E5 native and browser verification, while E8 has only size/WASM verification.
