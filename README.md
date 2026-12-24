# PWA BYOK Coding Studio

A browser-based coding workspace with local files, reviewable agent changes, session history and sandboxed HTML, TypeScript, React and Vue previews. The Rust engine runs through WebAssembly in a worker. A local scripted model is available for development; real providers require your own key.

## Live test build

Every push to `main` that passes verification is published to <https://yapweijun1996.github.io/PWA-BYOK-Coding-Studio/>. The local scripted model is not available there unless you run it on your own machine.

## Start from a clean checkout

Use Node.js 24 with npm, stable Rust via rustup, and a browser with Web Locks and durable site storage. Use a secure origin (HTTPS or loopback). Install development dependencies; `wasm-pack` comes from the npm lockfile, not a global installation. The first build needs network access for toolchain downloads.

```sh
rustup target add wasm32-unknown-unknown
npm ci
npm run dev -- --port 4178 --strictPort
```

Open `http://127.0.0.1:4178/agent-workspace.html`. For scripted agent requests run `node scripts/mock-llm.mjs` in another terminal. To use a real provider, open Settings and review what will be sent. Requests and tool results leave the browser when using a real provider. Never put credentials in project files. Device encryption does not protect against scripts running in the same origin. Check the storage status before relying on a saved key or leaving a shared device.

Workspaces are local to the browser profile and origin, including the port. Export ZIP backups before clearing site data. Sample and restored workspaces support local editing and previews; they cannot send a picked edit to the provider's separate agent workspace. If two storage backends contain a manifest for the same workspace, opening stops rather than merging or overwriting either copy. Preserve both and restore from a known backup in a separate profile before attempting recovery.

## Build and verify

```sh
npm run build
npm run preview
```

`dev`, `build` and `build:test` first rebuild the locked WASM package under `src/wasm`. Run `npm run wasm:build` after editing Rust while the dev server is running. Production output is `dist/`. The service worker precaches the shell; the large preview compiler needs a successful online first use before it is cached.

Install Chrome or Chromium (set `CHROME_PATH` if needed). Keep loopback ports 4173 and 4178 free. From a clean checkout after `npm ci` and Rust setup, run:

```sh
npm run verify
```

This builds production assets, checks the [size budgets](scripts/check-budget.mjs), runs TypeScript checks including unused symbols, then executes Rust and browser suites. Browser tests use temporary profiles and stubbed provider calls; no paid key is required. `npm test` runs the suites against already generated WASM. `npm run test:ui` isolates provider and preview journeys. GitHub Actions runs the verification command on pull requests and pushes to main. It does not deploy.

## Measure performance

`npm run profile` builds production assets and measures five isolated Chrome contexts on loopback. It reports min/median/max for startup, first contentful paint, post-GC JavaScript heap, sample preview, and worker calls. `node scripts/run-test-page.mjs bench.html 90000` runs the separate seeded JS vs WASM diff comparison after WASM is built. Run these on an idle machine, not alongside the test suites. See [runtime measurements](docs/RUNTIME-PROFILE.md) for methodology and limitations.

See [architecture](docs/ARCHITECTURE.md) for ownership, storage and approval details.
