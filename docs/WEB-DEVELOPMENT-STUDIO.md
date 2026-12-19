# Web Development Studio

**Product and design proposal · 17 December 2026 · Pending review**

Open a web project in the PWA, see the page beside its source, select something that looks wrong, and review a change in context. The first useful session should work with a ZIP, a browser and no model key. A developer who adds a key can ask the agent for a patch without handing it control of the website.

[Existing architecture and evidence](ARCHITECTURE.md) · [Current workspace guide](OPFS-GUIDE.md) · [Project tracker](../task.md)

The repository documents ZIP recovery and a reviewed agent demo. This proposal connects those workflows to a source editor, a local website preview and visual editing. PRD V1.1 governs. The proposed Core Architecture Contract V1.0 (C11) starts with inert preview. This design extends Ultra Premium UI/UX V2.0. The [milestone checklist](../task.md#web-development-studio-proposal) tracks pending work separately from verified features.

## 1. A first project in five minutes

Imagine the owner of Pomelo STEM wants a clearer homepage on phones. The project contains `index.html`, `styles/hero.css`, `app.js` and a local logo.

1. **Open the project.** Verify the ZIP and restore it to a new workspace. Show the files, exclusions and storage estimate. Offer **Open sample** for someone who wants to try the workflow first.
2. **Choose the page.** Suggest the root `index.html`. If several pages qualify, show their paths. Allow a production URL as an optional reference. Opening the local page needs no request to that URL.
3. **Inspect the baseline.** Open **Split** at saved revision 12. Show **Static preview · Scripts off** and list omitted features. Pin this revision as **Before** for this session.
4. **Edit by hand.** Change the heading to “Build something amazing.” The text diff updates while typing. The page stays on revision 12 and says **Unsaved edits**. Save locally to create revision 13. Refresh the page only after the write succeeds.
5. **Select the button.** In **Pick**, select **Get Started**. See the markup, the style rule and the number of other matches. Choose **This button** or **All primary buttons** before requesting a change.
6. **Request a change.** “Give this button a purple gradient, make it larger and add a gentle hover effect.” Review the exact source excerpts and model destination. Keep the keyboard focus ring and respect reduced motion.
7. **Review the effect.** Compare the proposed CSS with revision 13. When supported, an explicit **Compare appearance** action shows a separate inert illustration of the patch. Check the narrow and wide layouts. Rejecting the change leaves revision 13 intact.
8. **Apply locally.** Approve the reviewed patch once. On success, show revision 14 and refresh from its saved bytes. Verify the heading, button and unchanged footer. Export a ZIP. Git and deployment require their own actions and capabilities.

The first release can deliver steps 1–4 and export. Steps 5–8 describe the visual editing milestone. A local save never publishes a website.

## 2. Three ways to start

| Mode | User supplies | Studio provides | Boundary |
|---|---|---|---|
| Local development · first | A verified ZIP, sample or existing workspace. Folder and repository import can follow. | Source editing, isolated local rendering, review and export. | The workspace owns saved files. Editing works without a provider. |
| Website inspector · optional | A reference URL and, independently, a source project the user can edit. | Open externally by default. Offer an embedded reference only where permitted. Compare it with the selected local page. | A URL identifies a site. It grants no repository, DOM or deployment rights. |
| Remote development · exploratory | A user-managed development environment such as a Mac mini or VM. | A future connection could display an authorized development URL and report actual build results. | Outside the current serverless baseline. Requires a separate architecture decision and an explicit connection. |

Keep the **reference URL**, **workspace and entry file**, and **runtime** visible as separate choices. For example, associate `/products` with `pages/products.html` manually. Label this association **User linked** until a deployment record can establish a matching revision. Removing a reference leaves local files intact.

A site can restrict embedding through [CSP frame-ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors). The [same-origin policy](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Same-origin_policy) restricts access to an embedded cross-origin document. If inspection is unavailable, offer **Open externally** and **Link source**. A future site integration or browser extension would require explicit per-site authorization. Never bypass a site's embedding policy.

## 3. Workspace design

Use the V2 graphite and jade theme for Studio controls. Keep the website's own colors intact. Reserve a dashed violet outline and a text label for selection. Put the selected element and the next action beside each other.

```text
Pomelo STEM   /   index.html       Saved r13      Code   [Split]   Preview    Export
┌─ Files ─────────┬─ Editor ──────────────────┬─ Local preview · r13 ───────────────┐
│ ▾ styles        │ styles/hero.css           │ [Browse] Pick   390 px   Reload Stop│
│   hero.css      │                           │                                     │
│ ▸ assets        │ .primary {                │   Pomelo STEM                       │
│   index.html    │   padding: 8px 16px;      │   Build something amazing.          │
│   app.js        │ }                         │   ┌─ button#hero-cta ─┐             │
│                 │                           │   │   Get Started     │             │
│                 │                           │   └───────────────────┘             │
├─────────────────┴───────────────────────────┴─────────────────────────────────────┤
│ Selection   button#hero-cta   Open markup   Open styles   3 shared matches        │
│ Agent       [Describe the change…]             2 excerpts   Review before sending │
│ Problems 1    Console    Changes    History             Static preview · JS off   │
└───────────────────────────────────────────────────────────────────────────────────┘
```

- **Desktop.** Resize the editor and page independently. Collapse Files first. Open Agent or Review in a drawer when needed. Keep the page visible during review and place approval controls in trusted Studio chrome.
- **Tablet.** Use two panes in landscape. In portrait, switch between Code and Preview with a persistent selection chip. A bottom sheet holds the agent conversation.
- **Phone.** Use Files, Code, Preview, Agent and Review tabs. Tapping an element in Pick opens a sheet with **Open source** and **Ask AI**. Preserve the draft, selection, scroll position and pending review when switching tabs or rotating. Keep Stop reachable above the keyboard.
- **Keyboard and accessibility.** Offer a searchable element list by role and accessible name. Enter opens the source, Escape exits Pick and restores focus. Announce revision changes and failures without reading every log line. Provide text labels for status and diff direction.
- **Responsive checks.** Offer 390, 768 and 1440 CSS pixel presets plus a custom width. Show the actual width and any scale applied to fit. Label these as viewport checks. Keep real-device verification separate.

### What the page is showing

| Visible state | User action and result |
|---|---|
| No entry | Choose an HTML page or open the source tree. Never run a package script to discover an entry. |
| Saved r13 · Static | Browse the supported layout. Open **Omitted features** to see blocked assets, styles and scripts. |
| Draft ahead of r13 | Save or cancel. Keep the draft diff available and the saved page unchanged. |
| Proposal against r13 | Inspect the patch. An optional inert comparison carries a **Proposed · Unsaved** watermark and cannot replace the saved page. |
| Saved r14 · Showing r13 | A refresh failed. Explain the first error, offer **Retry r14** and disable stale element actions. Preserve the successful save. |
| Conflict | Keep the draft, show the current revision and offer a three-way comparison. Require a fresh review after resolving it. |
| Stopped or unsupported | Preserve editing and ZIP export. Show the reason and the next supported action. |

## 4. Visual AI Coding

### From a selected element to a source change

Start with static HTML and local CSS. The Studio parser records the source span for each supported element and rule before rendering. It assigns a short-lived node ID scoped to the workspace, revision, entry and render generation. Keep the lookup table in Studio memory. Strip project-supplied mapping attributes. Never add tracking IDs to saved files.

For the inert version, let the user select a node in a trusted outline linked to the preview. Direct picking requires a tested hit-test mechanism. A future isolated renderer may report a node ID and bounds to Studio. An opaque frame cannot be treated as a DOM the parent can inspect freely. Until that bridge is admitted, offer **Find in source** from the outline.

| Evidence | What Studio shows | Allowed next step |
|---|---|---|
| Exact source span and matching file hash | The HTML tag and its current path and line | Open the file or prepare a scoped request. |
| Multiple matching rules or repeated component | Candidate rules, shared uses, viewport conditions and unresolved cases | Ask the user to choose the scope. Show other pages that may change. |
| Generated DOM, stale build or missing mapping | **Source uncertain** with a reason | Search by text or selector locally, or refresh and pick again. No automatic target. |

A source map can help translate compiled positions. To identify a rendered React or Vue instance, a later compiler integration should also track component call sites and repeated instances. Distinguish template, input data, shared theme token and final CSS rule. Show **All instances** only when the affected set is known. Invalidate mappings on rebuild, workspace switch or revision change.

### Example review card

| Field | Example |
|---|---|
| Selection | Get Started · `button#hero-cta` · home page · r13 |
| Evidence | `index.html` contains the element. `styles/hero.css` defines a shared `.primary` rule with three matches in this example. |
| Requested scope | This button only. Preserve text, destination, focus style and the other two buttons. |
| Proposed patch | Add a scoped style using the project's existing tokens where available. Increase padding, apply a violet gradient and limit motion to users who permit it. |
| Checks to show | Text fits at 390 px, focus remains visible, contrast across the gradient, hover and reduced motion, unrelated buttons unchanged. Mark each as passed, failed or untested. |
| Actions | Open source · Compare appearance when available · Reject · Approve local patch |

**Agent context.** First resolve candidates locally. Show the provider, destination, selected snippets, exclusions and estimated size before sending. Keep screenshots, console history, form values, cookies, hidden DOM and unrelated files out by default. Treat page text and error messages as untrusted input. A selection cannot grant file access or trigger a model request.

**Review.** Resolve dirty edits before starting a writable agent review. The agent proposes the smallest useful patch through the dispatcher. Preserve the current grouped approval flow. For future partial acceptance, rebuild the exact selected patch, rerun checks and request a new approval. Never reuse a grant for different bytes. Apply only if the workspace, revision, file hashes, ordered operations, scope and expiry still match. Reject, stop and stale approval leave the saved project unchanged.

**Return to the page.** Refresh after a successful commit. Re-select only a uniquely matched element in the new render. Offer **Compare with before** and, when a checkpoint exists, **Restore as new revision** with explicit confirmation. Never imply that restoring local files reverses a deployment.

## 5. Live Preview Engine

```text
Trusted Studio
  Files / Editor ── save ──────────────┐
  Agent / pi-ai ── review ── dispatcher ┴── Workspace transaction ── OPFS
  Rust WASM worker ── diff / search                │
                                                   │ committed snapshot
  Preview controller ◀─────────────────────────────┘
    ├── entry resolver and asset allowlist
    ├── source index and diagnostics
    └── isolated renderer ── page displayed inside Studio

Future alternatives subject to separate review
  Optional browser build runtime    User-managed remote development environment
```

TypeScript owns project access, approval, snapshot selection, the source index and renderer lifetime. Rust WASM provides bounded computations with no I/O; each is measured against a JavaScript baseline and the result recorded (see the own-engine direction in [HARNESS-REFERENCE-PLAN.md](HARNESS-REFERENCE-PLAN.md) section 6). The provider adapter alone receives the in-memory model key. The renderer receives only validated presentation data or explicitly permitted build artifacts. It has no access to the agent, workspace handles, approval store or credentials.

### Render lifecycle

1. **Resolve.** Capture workspace ID, committed revision, canonical entry path, renderer mode and a fresh generation ID. Read consistent bytes through the workspace service. If that revision becomes unavailable, stop and offer to reload.
2. **Collect.** Walk only reachable, permitted files. Resolve HTML links relative to the page and CSS URLs relative to the stylesheet. Normalize paths before authorization. Reject traversal, protected files, unsupported content, cycles and oversized graphs. Report missing resources with the referring file and line.
3. **Prepare.** For the first renderer, translate an allowlisted subset of HTML and CSS plus decoded local raster images into an inert representation. Drop active content, remote references, forms, embedded documents and unsafe URL-bearing rules. Never insert raw project markup into Studio. If faithful rendering is impossible, explain the omission or fall back to escaped source.
4. **Present.** Give each render its own disposable context. Show revision, mode, viewport, build status and omitted features outside the frame. Local links can request a Studio-controlled page choice from a validated list. A preview cannot open arbitrary destinations.
5. **Refresh.** On successful save or approved commit, coalesce changes and render the latest committed revision. Ignore late results from old generations. A full reload may reset page state. Call it hot module replacement only when a supported adapter actually preserves state.
6. **Stop.** Cancel pending work, close channels, remove the frame, release snapshot references and object URLs, and invalidate selections. Stop on workspace change as well. A failed preview must never require a workspace rollback.

### Capability ladder

| Stage | Candidate and limits | Evidence needed to enable it |
|---|---|---|
| Inert static view | C11 allowlisted HTML, CSS and local assets, scripts off. Text-only fallback. | Correct layout on a documented fixture set, isolation failures denied, stop and restart verified. |
| Executable static project | A separate sandboxed frame or isolated static origin for compatible local JavaScript. | Independent S6 evidence for each supported configuration, plus resource limits and teardown. Stay inert on failure. |
| Frontend compilation | Evaluate esbuild-wasm for selected TypeScript and JSX transforms, an explicit Vue adapter for SFCs, and Sandpack as a comparison candidate. | Pin versions, audit dependencies, verify offline behavior and source mapping. Report missing imports and type-check status separately. |
| Browser development runtime | Evaluate WebContainers or an equivalent for selected Node, Vite, test and HMR workflows. | Confirm licensing, hosting headers, browser support, isolation, dependency grants, limits and reproducible fixture builds. |
| Remote environment | Separate future decision for user-managed backends, such as Python, Node or Rust services. | Define pairing, identity, allowed project root and commands, encrypted transport, revocation, audit and disconnect behavior before connecting. |

Each project gets a capability panel covering rendering, script execution, build, test, network and export. Show **Available**, **Blocked** or **Untested** with a reason. Running a build must use an isolated copy. Reconcile generated files only through a reviewed patch. A preview success supplies no build, test or deployment evidence.

## 6. Isolation and recovery

The S6 decision applies to each browser, renderer and hosting configuration. A new capability stays disabled until its containment and failure behavior have been demonstrated.

| Risk | Proposed control | Required observation |
|---|---|---|
| Access to Studio state | Start with an inert renderer in an isolated context. Never combine script execution with same-origin privileges on the Studio origin. Keep project code away from the app service worker. | Test fixtures cannot read parent data, synthetic keys, browser storage or another workspace. |
| Unexpected traffic | Deny external traffic by default. Restrict resource types, navigation, form submission, popups and downloads. Keep Studio provider policy separate. | Independent network observation shows no unauthorized requests from CSS, images, scripts, frames, navigation or redirects. |
| Forged selection or logs | No general command channel. For future observations bind the exact frame, session, channel, nonce, generation and schema. Check the expected origin where available. An opaque origin alone proves nothing. | Reject unknown types, wrong senders, replay, oversized data and messages after Stop. Even valid events cannot read files, approve edits or call tools. |
| Hung or noisy project | Bound file count, decoded bytes, message rate, log volume and build time. Discard superseded work and test termination under load. | Stop remains usable. If reliable interruption cannot be demonstrated, disable that execution mode. |
| Misleading diagnostics | Display bounded, escaped and redacted messages with source revision, timestamp, renderer and location if known. Keep build errors separate from project output. | A project log cannot impersonate a Studio approval, manufacture a passing test or reach the provider automatically. |
| Interrupted save or stale tab | Read the durable revision again before refresh. Keep unsaved drafts separate from preview state. | A failed commit produces no new saved view. A failed render leaves the committed revision recoverable. |

The [iframe sandbox rules](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe) describe the origin and script restrictions. [CSP connect-src](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/connect-src) covers script connections such as fetch and WebSocket. Test other resource types and navigation separately. Follow [message sender and payload validation guidance](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage) for any future bridge.

### When something breaks

For a missing logo, show **Could not load assets/logo.png from index.html** with **Open reference** and **Find file**. For a runtime error, show the first relevant frame and offer **Explain selected error**. The user can inspect and redact the proposed context before sending it. An agent fix goes through the same review and rerun flow. End with a record of what was checked, what changed between revisions and what remains untested.

If a capability regresses, disable that adapter, destroy its contexts and return to the last supported inert view or escaped text. Keep source editing, local recovery and export available. No preview metadata is required to reopen the project.

## 7. Delivery and acceptance

This is a proposed sequence for the preview workstream. It leaves project phase estimates and other release gates unchanged. The first two milestones together pursue the static preview goal. An inert-only result leaves JavaScript support outstanding. Basic error reporting and reload start in P0. Framework-specific hot replacement depends on an admitted runtime.

> **Status 2026-12-17 (headless Chrome only):** M1, M2 and M3 are verified, and M4 has a first slice (pick to source line). Details and limits are in [ARCHITECTURE.md section 7.2](ARCHITECTURE.md). Firefox and Safari are untested.


| Milestone | Deliverable | Acceptance example |
|---|---|---|
| M1 · P0 | Saved HTML and CSS beside the editor, local assets, widths, Reload, Stop and diagnostics | Import Pomelo, disconnect, change the heading and save. The new page shows the saved revision. Cancelled edits never appear. Unsupported scripts are listed. |
| M2 · P0 | S6-gated local JavaScript and bounded error console | A local button updates a counter in a supported browser. A failing script reports the right revision. Isolation and teardown cases pass independently. Otherwise scripts stay disabled. |
| M3 · P0 discovery | TypeScript, React and Vue fixtures with a capability report | For each fixture, show a real rendered result or a specific unsupported reason. Compare cold build, edit-to-render time, memory and offline behavior. |
| M4 · P1 | Pick, source mapping, scoped visual requests and before/after review | Apply the Pomelo gradient only to the intended CTA. Demonstrate ambiguity, rejection, stale approval and no changes to shared buttons. |
| M5 · P1 integration | Authorized repository import and optional remote Git workflow, alongside the separate local Git track | Show the actual branch, base and staged diff. Commit and push require separate actions. A failed push preserves local work. |
| M6 · P1 evaluation | Optional browser runtime, virtual terminal integration, HMR and test reporting | Demonstrate an approved dependency set, a real command result, cancellation and a clear unsupported-command path. |
| M7 · P2 | Visual QA across pages, responsive comparisons and opt-in local captures | Compare the same entry, viewport, theme and renderer. Flag changed regions for review. Label unavailable captures and exclude private content by default. |
| M8 · Separate decision | Remote development and authorized website inspection integrations | Review the trust model first. A disconnected environment leaves local work intact. No automatic project sync, remote execution or deployment. |

**Pilot scorecard.** Measure time from ZIP selection to first supported render, save-to-visible latency, peak memory, mapping accuracy on labeled elements and the number of unintended edits. Record fixture size, device, browser and sample count. Report median and p95 for timings. Require zero unauthorized writes or network disclosures in the isolation suite. Treat untested browsers as unknown.

**Fixture pack.** Include a multi-page Pomelo site with nested assets, shared styles, a missing image, a script-only page, a repeated component, a stale second tab and a deliberately unsupported backend. Run offline reopen, denied resource, stopped render, late message, failed commit, narrow layout and keyboard-only review cases. Exercise Chrome, Firefox, Safari and an actual iPhone before claiming support for each.

**Decisions to revisit after the pilot.** Which missing CSS features most affect real projects? Does a second static origin justify its offline and hosting cost? Which framework produces reliable mappings on the target devices? Use these results to choose a compiler and runtime. Keep Git publication, extensions and remote execution independent of everyday local editing.

## 8. Design references

- **PRD V1.1** in the project KB, especially J06, UX-03–04, ED-05–07, PV-01–10, RT-07, SC-03, SC-10, GT-01–08 and S6. These define the preview, authorization and evidence requirements.
- **Core Architecture Contract V1.0, Part II**, proposed C11 and CAC-X02/X05. These inform the inert starting point and isolation tests.
- **Ultra Premium UI/UX Design V2.0**, proposed workspace, preview, review and context controls. The Pomelo scenario and element picker extend the two supplied visual concepts.
