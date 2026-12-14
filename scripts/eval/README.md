# Real-Model E2E Eval Suite (Opt-In)

This folder holds opt-in end-to-end evaluation scripts that launch isolated Electron + Gateway + API + Temporal Worker instances against a real model configured in local `.env`.

- **Never run automatically** by `pnpm test:*` (all default regression suites remain strictly offline and free).
- **Zero secrets in code**: scripts read `.env` at runtime and store logs, screenshots, and JSON reports under `.data/evals/` (gitignored).

## Prerequisites

1. Node 24 (`engines.node: >=24.12.0 <25`) and `pnpm 11.25.0`.
2. Local infrastructure running (`pnpm infra:up`).
3. Real model configured in `.env` with `PBA_ALLOW_MODEL_CALLS=true`.

## Available Suites

- **Edge & Resilience Suite** (`scripts/eval/edge-suite.mjs`):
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
