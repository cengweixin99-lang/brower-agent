import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { superviseProcess } from "../scripts/supervise.mjs";

test("launcher replaces a killed child but respects normal desktop close", { timeout: 10000 }, async () => {
  const children = [];
  let stopping = false;
  let failed;
  const manager = superviseProcess(
    () => {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 800)"], {
        stdio: "ignore",
      });
      children.push(child);
      return child;
    },
    {
      stopping: () => stopping,
      stop: (failure) => {
        stopping = true;
        failed = failure;
      },
      report: () => {},
      normalCloseStops: true,
      retryDelay: 10,
    },
  );
  try {
    const first = manager.child;
    first.kill("SIGKILL");
    for (let i = 0; i < 100 && !stopping; i++) await delay(20);
    assert.equal(children.length, 2);
    assert.notEqual(manager.child.pid, first.pid);
    assert.equal(failed, false);
    assert.equal(stopping, true);
  } finally {
    stopping = true;
    for (const c of children) c.kill("SIGKILL");
  }
});

test("repeated crashes and spawn failures have bounded retries", { timeout: 10000 }, async () => {
  for (const missingBinary of [false, true]) {
    let count = 0,
      stopped = false,
      failed;
    const backoffs = [];
    superviseProcess(
      () => {
        count++;
        return spawn(
          missingBinary ? "/missing-workbench-binary" : process.execPath,
          ["-e", "process.exit(1)"],
          { stdio: "ignore" },
        );
      },
      {
        stopping: () => stopped,
        stop: (failure) => {
          stopped = true;
          failed = failure;
        },
        report: (ms) => backoffs.push(ms),
        maxRetries: 2,
        retryDelay: 10,
      },
    );
    for (let i = 0; i < 100 && !stopped; i++) await delay(20);
    assert.equal(failed, true);
    assert.equal(count, 3);
    assert.deepEqual(backoffs, [10, 20]);
  }
});
