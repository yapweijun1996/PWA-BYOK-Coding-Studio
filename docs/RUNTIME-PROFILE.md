# Local runtime profile

Measured on macOS arm64, Chrome 159.0.8154.110 headless, GPU disabled, 1440 × 900, loopback Vite preview, no provider calls. Run `npm run profile` after setup. Five fresh browser contexts share one Chrome process. Times are milliseconds; heap values are MiB. These are observations, not CI thresholds or device guarantees.

| Production journey | Min | Median | Max |
| --- | ---: | ---: | ---: |
| Fresh context: first contentful paint | 48 | 52 | 64 |
| Fresh context: workspace ready | 129.2 | 137.8 | 149.2 |
| Service-worker-controlled navigation: first contentful paint | 20 | 20 | 32 |
| Service-worker-controlled navigation: workspace ready | 40.1 | 40.4 | 43.5 |
| Open sample to iframe load | 30.7 | 33.2 | 35.5 |
| New worker through version reply, assets warm | 4.3 | 4.4 | 5.0 |

Ready means the workspace reports `Ready` with the provider selector enabled. The cold measurement includes seeding local data; the second navigation reuses it. These measurements do not isolate a service worker speedup. Iframe load is not a visual paint measurement.

The median page-target JS heap after forced collection was 2.92 MiB fresh, 2.91 MiB warm, 4.91 MiB with the preview, and 4.92 MiB after five compare-dialog open/close cycles with the preview still mounted. Each cycle checked iframe disposal. This is not peak RSS, a measurement of separate worker or iframe processes, or proof of leak freedom.

## Production worker

A fresh worker per context processes sizes in ascending order. Every hundredth deterministic row is edited. Diff counts and anchored grep match counts must agree with the fixture. Times include message transfer unless labeled worker-only; worker-only includes bindings and JSON parsing. The smallest case pays first-call costs.

| Lines | Diff round trip, median ms | Diff worker-only, median ms | Grep round trip, median ms |
| ---: | ---: | ---: | ---: |
| 1,000 | 1.6 | 1.6 | 3.8 |
| 20,000 | 5.7 | 5.5 | 3.1 |
| 100,000 | 32.5 | 30.9 | 8.8 |

## Separate JS comparison

`node scripts/run-test-page.mjs bench.html 90000` uses the dev server, a warmed worker, and a different fixture: seeded 1% mixed insertions, deletions and replacements. Medians of three runs, milliseconds. Added and removed counts agreed on all three workloads; this is not a byte-for-byte patch comparison.

| Lines | JS diff | WASM round trip | WASM worker-only |
| ---: | ---: | ---: | ---: |
| 1,000 | 0.7 | 0.5 | 0.5 |
| 20,000 | 5.8 | 6.9 | 6.4 |
| 100,000 | 88.4 | 37.0 | 34.7 |

Keep large diffs off the main thread. The 100k mixed workload took about 2.4× less time through the worker, but the 20k case favored JS. Do not add a size-based dispatch threshold from one machine or compare the different fixtures as a before/after change.
