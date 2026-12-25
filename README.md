# PWA BYOK Coding Studio

A browser-based coding workspace with local files, reviewable agent changes, session history and sandboxed HTML, TypeScript, React and Vue previews. The Rust engine runs through WebAssembly in a worker. Agent requests need your own OpenAI, Anthropic or OpenRouter key; files, editing, previews and ZIP backups work without one.

## Live test build

Every push to `main` that passes verification is published to <https://yapweijun1996.github.io/PWA-BYOK-Coding-Studio/>. Other sites under the same `github.io` address share its browser origin and could read a key saved there, so use a low-limit key for testing.

## Start from a clean checkout

Use Node.js 24 with npm, stable Rust via rustup, and a browser with Web Locks and durable site storage. Use a secure origin (HTTPS or loopback). Install development dependencies; `wasm-pack` comes from the npm lockfile, not a global installation. The first build needs network access for toolchain downloads.

```sh
rustup target add wasm32-unknown-unknown
npm ci
npm run dev -- --port 4178 --strictPort
```

Open `http://127.0.0.1:4178/agent-workspace.html`. To send agent requests, select **Add API key** and review what will be sent. Requests and tool results leave the browser for the provider you chose. Never put credentials in project files. Device encryption does not protect against scripts running in the same origin. Check the storage status before relying on a saved key or leaving a shared device.

Workspaces are local to the browser profile and origin, including the port. Export ZIP backups before clearing site data. Sample and restored workspaces support local editing and previews; they cannot send a picked edit to the provider's separate agent workspace. If two storage backends contain a manifest for the same workspace, opening stops rather than merging or overwriting either copy. Preserve both and restore from a known backup in a separate profile before attempting recovery.

## Build and verify

```sh
npm run build
npm run preview
```

`dev`, `build` and `build:test` first rebuild the locked WASM package under `src/wasm`. Run `npm run wasm:build` after editing Rust while the dev server is running. Production output is `dist/`. The service worker precaches the shell, and an installed copy updates itself when it is idle (the version is in `package.json`; Settings shows it); the large preview compiler needs a successful online first use before it is cached.

Install Chrome or Chromium (set `CHROME_PATH` if needed). The suites that use the Vite server ask for ports 4173, 4174 and 4178 and take a free port when another program holds one. Two ports are fixed and must be free: 4185 (update test) and 4399 (isolation test, TCP, with UDP 4399 and 4400). From a clean checkout after `npm ci` and Rust setup, run:

```sh
npm run verify
```

This builds production assets, checks the [size budgets](scripts/check-budget.mjs), runs TypeScript checks including unused symbols, then executes the Rust and browser suites, including the preview isolation suite (`npm run test:s6`). Browser tests use temporary profiles and stubbed provider calls; no paid key is required. `npm test` runs the suites against already generated WASM. `npm run test:ui` isolates provider and preview journeys. GitHub Actions runs the verification command on pull requests and pushes to main, and publishes main when it passes.

`scripts/mock-llm.mjs` is a scripted model server for tests only; the app has no option to use it. To run the agent flows, start it and a dev server on port 4178, then run `node scripts/headless-agent.mjs`. The runner enters a fake OpenRouter key and redirects provider requests to the script through Chrome's debugging protocol, so no request leaves the machine. `npm run verify` and CI run only its `--providers` and `--preview` flows. After a change to conversations, tools, context or the model loop, also run it with `--session`, `--features`, `--tools`, `--context` and `--llm`, and once without a flag.

## Measure performance

`npm run profile` builds production assets and measures five isolated Chrome contexts on loopback. It reports min/median/max for startup, first contentful paint, post-GC JavaScript heap, sample preview, and worker calls. `node scripts/run-test-page.mjs bench.html 90000` runs the separate seeded JS vs WASM diff comparison after WASM is built. Run these on an idle machine, not alongside the test suites. See [runtime measurements](docs/RUNTIME-PROFILE.md) for methodology and limitations.

See [architecture](docs/ARCHITECTURE.md) for ownership, storage and approval details.
