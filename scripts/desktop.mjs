// One desktop stack. Mock/real only selects a provider; UI and execution stay identical.
process.env.PBA_EXECUTION_MODE ??=
  process.env.PBA_MODEL_MODE === "pi" && process.env.PBA_ALLOW_MODEL_CALLS === "true" ? "pi" : "mock";
process.env.PBA_WORKBENCH_SCHEMA ??= "wb_desktop";
await import("./workbench.mjs");
