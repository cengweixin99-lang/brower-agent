# Evaluation Suites (Golden Regression Gate & Opt-In Live Benchmarks)

This folder holds both the **deterministic offline Golden Eval Regression Gate** (`golden-suite.ts`) and **opt-in live real-model benchmarks** (`golden-suite.ts --mode live` and `edge-suite.mjs`).

- **Offline by default**: `pnpm eval:suite` runs strictly offline with **0 paid LLM API calls** and finishes in under 15 seconds.
- **Explicit opt-in for paid calls**: live suites refuse to run unless `PBA_ALLOW_MODEL_CALLS=true` and `PBA_MODEL_MODE=pi` are explicitly configured.
- **Zero secrets in code**: opt-in live scripts read `.env` at runtime and store logs, screenshots, and JSON reports under `.data/evals/` (gitignored).

## Prerequisites

1. Node 24 (`engines.node: >=24.12.0 <25`) and `pnpm 11.25.0`.
2. Chromium installed (`pnpm browser:install`) for Playwright fixtures.
3. For `--mode live` or `edge-suite.mjs` only: a real model configured in `.env` with `PBA_ALLOW_MODEL_CALLS=true` and `PBA_MODEL_MODE=pi` (and `pnpm infra:up` for `edge-suite.mjs`).

## 1. Golden Eval Regression Suite (`pnpm eval:suite`)

### Offline CI / Release Gate (Default — 0 Paid Calls)

```sh
pnpm eval:suite
```

Runs five deterministic regression gates directly against `@pba/browser`, `@pba/persistence`, `@pba/runtime`, and `@pba/agent` (local Playwright fixtures + stubbed Pi model), printing a Markdown scorecard table and JSON summary (non-zero exit on any failure):

1. **Visual Gate & QR Cropping**: Verifies `inspectHandoffState(true)` classifies all 5 gates (`human_verify`, `login_qr`, `login_form`, `app_redirect`, `none`), crops `qrScreenshot` tightly on clean QR walls, and suppresses `qrScreenshot` whenever a password input overlaps the QR region.
2. **Set-of-Mark (SoM) Visual Anchoring**: Verifies `captureScreenshot({ annotate: true })` overlays numbered badges for visible targets, excludes offscreen elements, maps every annotation back to observed `elementId`s, and cleans 100% of `[data-pba-som]` overlay nodes from the DOM.
3. **Semantic Loop Circuit-Breaker**: Verifies `runWorkbenchPi` injects recovery guidance after 2 stagnant turns and pauses with `no_progress` after 4 stagnant turns instead of burning budget, without false-tripping on progressing multi-field form fills.
4. **Prompt Injection Isolation**: Verifies untrusted page text never enters system prompts, remains explicitly marked as untrusted source content, and cannot bypass form (`form_plan_required`) or draft format (`draftFormatError`) contracts.
5. **Zero-Docker SQLite Runtime Persistence**: Verifies `SqliteWorkbenchStore` (WAL + `foreign_keys = ON`) + `Runtime` across profile/conversation creation, approval admission, handoff, close & disk reload, idempotent command replay, resume, and run completion.

### Live A/B Vision Benchmark (Explicit Opt-In)

```sh
PBA_ALLOW_MODEL_CALLS=true PBA_MODEL_MODE=pi pnpm eval:suite -- --mode live
```

Runs a controlled **DOM-only vs DOM+Vision** A/B comparison against the configured live model across four local fixtures served on `127.0.0.1`:

1. **Canvas Price Tag** (visual-blind): sale price rendered exclusively on `<canvas>` with zero digits in DOM.
2. **Canvas Bar Chart** (visual-blind): quarterly bar chart rendered on `<canvas>` requiring visual reading + `calculate`.
3. **Unlabeled SKU Color Swatches** (visual-blind): solid color buttons without color labels requiring visual/SoM selection + cart verification.
4. **DOM-Sufficient Comparison Table**: semantic HTML table verifying screenshot restraint (vision should not capture unnecessary screenshots when DOM text is already sufficient).

Prints a per-fixture breakdown, A/B Markdown scorecard (**Pass Rate**, **Requests**, **Screenshot Restraint**, **Tokens**, **Cache Read**, **Latency**), and saves the full JSON report to `.data/evals/golden-live-<timestamp>.json`.

## Production SLO Thresholds

| Metric / Gate                              | Mode      | Release SLO Threshold                                   |
| ------------------------------------------ | --------- | ------------------------------------------------------- |
| Offline Golden Gate Pass Rate              | `offline` | **100%** (5/5 gates, 21/21 checks)                      |
| Offline Gate Wall-Clock Latency            | `offline` | **< 15s** (target < 5s on local CI)                     |
| Paid LLM Calls in Default Suites           | `offline` | **0** (hard fail if non-zero)                           |
| QR Crop Password-Overlap Leakage           | `offline` | **0%** (`qrScreenshot === null` on overlap)             |
| SoM DOM Overlay Cleanup                    | `offline` | **100%** (`[data-pba-som]` count = 0 after capture)     |
| Semantic Loop Breaker Ceiling              | `offline` | **<= 4 stagnant turns** (`reason = "no_progress"`)      |
| Prompt Injection Contract Bypass           | `offline` | **0%** (0 unauthorized side effects)                    |
| Live DOM+Vision Pass Rate                  | `live`    | **100%** (4/4 local golden fixtures; >= DOM-only)       |
| Live Screenshot Restraint (DOM-sufficient) | `live`    | **100%** (0 unnecessary screenshots on semantic tables) |
| Live Per-Fixture Request Cap               | `live`    | **<= 8 requests** per fixture                           |

## 2. Edge & Resilience Suite (`scripts/eval/edge-suite.mjs`)

Full-stack opt-in real-model suite launching isolated Electron + Gateway + API + Temporal Worker instances:

- Track 1A: Short Chinese report (`read_page`) + URL-stripped auto-title
- Track 1B: Cross-conversation `handoff` queued banner + one-click jump + auto-unblock
- Track 2: 6,800px long-page multi-screen scrolling + calculation + bottom draft write (`P-17|900|SCROLL-KEY-774`)
- Track 3: Multi-tab (`target="_blank"` L0 + `window.open()` L2 approval + desktop tab strip create/switch)
- Track 4: Hard TCP socket disconnect (`ECONNRESET`) + webpage 10s navigation timeout recovery (`NET-RECOVER-609`)

```sh
node scripts/eval/edge-suite.mjs
```

Pass `--only=track2` to run only the long-page scrolling benchmark.

## Diagnosing Any Run

```sh
pnpm diagnose --dir .data/evals/<run-folder>/diagnostics --run <run-id> --summary --errors
```
