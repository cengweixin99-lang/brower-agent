import { setTimeout as delay } from "node:timers/promises";

// Process replacement only: state recovery and execution fencing remain in the
// runtime/gateway. Normal desktop close is an intentional product exit.
export function superviseProcess(
  launch,
  { stopping, stop, report, normalCloseStops = false, maxRetries = 5, retryDelay = 500 },
) {
  const managed = { child: null };
  let failures = 0;
  const start = () => {
    if (stopping()) return;
    const started = Date.now();
    const child = launch();
    managed.child = child;
    let exited = false;
    const onExit = (code) => {
      if (exited) return;
      exited = true;
      if (stopping()) return;
      if (normalCloseStops && code === 0) {
        stop(false);
        return;
      }
      failures = Date.now() - started > 30000 ? 1 : failures + 1;
      if (failures > maxRetries) {
        stop(true);
        return;
      }
      const backoff = Math.min(5000, retryDelay * 2 ** (failures - 1));
      report(backoff);
      void delay(backoff).then(start);
    };
    child.once("exit", onExit);
    child.once("error", () => onExit(1));
  };
  start();
  return managed;
}
