# PRD 5.1 amendment — own engine direction

Status: owner direction recorded 2026-12-19; proposed text for the PRD V1.1 knowledge-base item. The repository does not contain the PRD file, so the KB item still needs this wording pasted by the owner.

## Proposed replacement text for PRD 5.1

The agent engine is owned by this project and written in Rust, compiled to WebAssembly, with TypeScript owning all authority and I/O. "Prefer JavaScript when it is smaller or faster" remains a measurement rule for individual hot paths, not a prohibition on owning a deterministic engine. An engine component may stay in Rust for ownership, one deterministic core and native testability even when a JavaScript baseline is faster, provided the measurement and its reason are recorded in `docs/ARCHITECTURE.md` section 5.2. Network calls, storage, API keys, approvals, workspace mutation and every user-visible permission decision remain in TypeScript host code and never move into the engine.

## Scope notes

- `crates/studio-core` is the deterministic core: session log validation/derive/repair, context planning, retry decisions, diff, patch validation, grep and indexed search. It performs no I/O.
- `pi-ai` remains the provider transport and the host remains the enforcer of approvals and path filters.
- The decision is recorded in `docs/HARNESS-REFERENCE-PLAN.md` section 1 and does not change the existing phase-status evidence in `task.md`.
