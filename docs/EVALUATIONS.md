# Web studio milestone evaluations and decisions

Status: evaluated 2026-12-19. These are decisions about optional capabilities, not claims that unbuilt integrations exist.

## M5 · Repository import and remote Git

**Evaluated options.** (1) ZIP restore remains the zero-account import path. (2) Local Git can run through a WASM Git library over an exported workspace snapshot. (3) Remote Git needs an OAuth app with PKCE, a user-selected repository and branch, and provider CORS support.

**Decision.** Keep ZIP restore and local editing independent. A future local Git action must import a workspace snapshot into a repository and create a commit locally. Commit and push must remain two separate actions. A failed push leaves the local commit and working tree intact, reports the remote rejection, and never rewrites history automatically. Remote Git is not enabled in this build.

**Verification plan before enabling remote Git.** Show the exact repository, branch, base commit and staged diff; require explicit authorization per repository; keep access tokens in the existing encrypted key store; verify commit-only, push-failure recovery and revoke/disconnect flows with a test repository.

## M6 · Browser runtime, terminal and hot reload

**Evaluated options.** WebContainers, Sandpack, and an equivalent isolated browser runtime. All require a cross-origin isolated deployment or hosted service, network/cache policy, dependency permission prompts and a per-session resource budget. A virtual terminal is only meaningful for a runtime with explicit command allowlists and cancellation.

**Decision.** Do not enable a browser runtime or terminal by default. The preview's sandboxed iframe covers static HTML/CSS/JS only. Implementing HMR would require admitting an isolated runtime, showing its dependency and network permissions, and proving cancellation and teardown; that is deferred to a separate decision. No unapproved command is sent to a remote host.

## M7 · Responsive comparison and local captures

The Preview panel's **Compare** dialog renders the current saved markup at 390, 768 and 1440 CSS pixels in isolated frames. It displays the entry, saved revision and renderer, and **Save layout record** downloads a local JSON record with those fields; it omits page content and private data by default. These are viewport checks, not real-device verification.

For actual local pixel captures, the opt-in `npm run capture:responsive` script (see `scripts/responsive-captures.mjs`) captures the preview iframe at the same widths in a disposable headless Chrome profile and writes PNGs plus a JSON manifest recording renderer, viewport and revision. Real Safari/iPhone/Firefox checks remain separate.

## M8 · Remote development and website inspection boundaries

**Evaluated boundaries.** A reference URL identifies a public site; it grants no repository, DOM, or deployment rights. Embedded inspection must respect `frame-ancestors` and same-origin restrictions, offer **Open externally** when embedding is unavailable, and never bypass site policy. A remote development environment is outside the serverless baseline and needs an explicit pairing, root, command, transport, revocation and audit design before any connection is added.

**Decision.** No automatic project sync, remote execution or deployment is added. Site inspection stays an external link/reference; remote development remains a separate architecture decision.

## Local Git and code-execution sandbox decision

- **Local Git:** optional client-side Git over a reviewed workspace snapshot is acceptable later, subject to M5's separate commit/push rule. It is not part of the default PWA shell.
- **Code execution:** no shell, OS process or arbitrary dependency execution is allowed in the Studio origin. Preview project scripts run only in the opaque sandbox after S6 gating. Any future Node/browser runtime requires the M6 isolation, permission and cancellation evidence first.
