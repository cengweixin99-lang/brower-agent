import assert from "node:assert/strict";
import { test } from "node:test";
import { BudgetAdmissionError } from "@pba/contracts/workbench";
import type { AgentDiagnostic } from "./diagnostics.ts";
import { createMockPiModel } from "./testing.ts";
import { runWorkbenchPi, type WorkbenchPort } from "./workbench.ts";
import { inputReservation } from "./workbench-meter.ts";

test("token admission refusal with requests remaining pauses once without replaying effects", async () => {
  let providers = 0,
    reservations = 0,
    dispatches = 0,
    actions = 0;
  const handoffs: string[] = [];
  const model = createMockPiModel(() => {
    providers++;
    return { tool: "browser_action", args: { action: { type: "wait" } } };
  });
  const refusal = new BudgetAdmissionError({
    reason: "token_limit",
    currency: "TOKENS",
    estimatedInputTokens: 48000,
    estimatedOutputTokens: 2048,
    requiredMicros: 50048,
    limitMicros: 70000,
    availableMicros: 42134,
    settledMicros: 27866,
    reservedMicros: 0,
    unknownMicros: 0,
    requests: 3,
    remainingRequests: 4,
    unknownRequests: 0,
    requestLimitReached: false,
    reservationExceedsAvailable: true,
    overrun: false,
  });
  await assert.rejects(
    runWorkbenchPi(
      model,
      {
        remainingRequests: async () => 4,
        calls: {
          reserve: async () => {
            if (++reservations === 2) throw refusal;
            return "first";
          },
          dispatch: async () => {
            dispatches++;
          },
          settle: async () => {},
          cancel: async () => {},
        },
        observe: async () => ({
          id: "o",
          url: "http://127.0.0.1",
          title: "fixture",
          text: "evidence",
          elements: [],
        }),
        act: async () => {
          actions++;
          return { state: "done", result: "waited", isError: false, actionId: "a" };
        },
        checkpoint: async () => {},
        handoff: async () => assert.fail("budget must not grant browser control"),
        pauseExecution: async (reason, prompt) => {
          assert.equal(reason, "budget");
          handoffs.push(prompt);
        },
        requestInput: async () => assert.fail("unexpected input"),
        plan: async () => {
          throw new Error("unexpected plan");
        },
      },
      "observe",
      [],
      new AbortController().signal,
      { instructions: [], actions: [] },
    ),
    (cause: unknown) => cause === refusal,
  );
  assert.equal(reservations, 2);
  assert.equal(providers, 1);
  assert.equal(dispatches, 1);
  assert.equal(actions, 1);
  assert.equal(handoffs.length, 1);
  assert.match(handoffs[0] ?? "", /不代表剩余额度为零/);
});

for (const mode of ["complete", "incomplete", "ignores_limit", "unverified_finish", "exhausted"] as const) {
  test(`durable request budget reserves closeout: ${mode}`, async () => {
    let remaining = mode === "exhausted" ? 0 : 2;
    let requests = 0;
    let actions = 0;
    const handoffs: string[] = [];
    const diagnostics: AgentDiagnostic[] = [];
    const model = createMockPiModel((context) => {
      requests++;
      const serialized = JSON.stringify(context.messages);
      assert.match(serialized, /remainingRequests/);
      if (requests === 1) return { tool: "browser_action", args: { action: { type: "wait" } } };
      assert.match(serialized, /final available request/);
      assert.ok(
        !context.messages.some(
          (m) => m.role === "system" && m.toolsAdded?.some((t) => t.name === "browser_action"),
        ),
      );
      assert.ok(
        context.messages.some(
          (m) => m.role === "system" && m.toolsAdded?.some((t) => t.name === "finish_task"),
        ),
      );
      if (mode === "complete" || mode === "unverified_finish")
        return { tool: "finish_task", args: { summary: "Verified observation" } };
      if (mode === "incomplete")
        return { tool: "request_handoff", args: { prompt: "Still missing evidence; not complete." } };
      return { tool: "browser_action", args: { action: { type: "wait" } } };
    });
    const port: WorkbenchPort = {
      remainingRequests: async () => remaining,
      diagnostic: (event) => {
        diagnostics.push(event);
      },
      calls: {
        reserve: async () => {
          assert.ok(remaining > 0);
          remaining--;
          return "call";
        },
        dispatch: async () => {},
        settle: async () => {},
        cancel: async () => {},
      },
      observe: async () => ({
        id: "o",
        url: "http://127.0.0.1/",
        title: "local",
        text: "evidence",
        elements: [],
      }),
      act: async () => {
        actions++;
        return { state: "done", result: "waited", isError: false, actionId: "a" };
      },
      checkpoint: async () => {},
      handoff: async (prompt) => {
        handoffs.push(prompt);
      },
      requestInput: async () => {
        assert.fail("unexpected input");
      },
      plan: async () => {
        throw new Error("unexpected chat plan");
      },
    };
    const execution = runWorkbenchPi(
      model,
      port,
      mode === "unverified_finish" ? "写入草稿" : "Observe and report only verified work",
      [],
      new AbortController().signal,
      { instructions: [], actions: [] },
    );
    if (mode === "complete") {
      assert.equal(await execution, "Verified observation");
      assert.equal(handoffs.length, 0);
    } else {
      await assert.rejects(execution);
      assert.equal(handoffs.length, 1);
    }
    assert.equal(requests, mode === "exhausted" ? 0 : 2);
    assert.equal(actions, mode === "exhausted" ? 0 : 1, "no new effect uses the closeout request");
    assert.ok(diagnostics.some((event) => event.stage === "budget.observed"));
  });
}

test("allowance of 1.2x single-turn reservation does not prematurely force closeout", async () => {
  let turn = 0;
  let actions = 0;
  let measuredTurnReservation = 0;
  const model = createMockPiModel((context) => {
    turn++;
    const serialized = JSON.stringify(context.messages);
    assert.doesNotMatch(
      serialized,
      /reserved for honest closeout/,
      "1.2x single-turn allowance must not strip browser tools or force premature closeout",
    );
    if (turn === 1) {
      measuredTurnReservation = inputReservation(context);
      return { tool: "browser_action", args: { action: { type: "wait" } } };
    }
    return { tool: "finish_task", args: { summary: "Completed without premature closeout." } };
  });
  // First measure baseline allowance cleanly: pick an allowance ~1.2x a normal turn (~7K–9K tokens).
  let dynamicAllowance = 12_000;
  const summary = await runWorkbenchPi(
    model,
    {
      remainingRequests: async () => 10,
      inputAllowance: async () =>
        measuredTurnReservation > 0 ? Math.ceil(measuredTurnReservation * 1.2) : dynamicAllowance,
      calls: {
        reserve: async (req) => {
          dynamicAllowance = Math.ceil(req.inputTokens * 1.2);
          return "call";
        },
        dispatch: async () => {},
        settle: async () => {},
        cancel: async () => {},
      },
      observe: async () => ({
        id: "o-headroom",
        url: "http://127.0.0.1/",
        title: "local",
        text: "evidence",
        elements: [],
      }),
      act: async () => {
        actions++;
        return { state: "done", result: "waited", isError: false, actionId: "a" };
      },
      checkpoint: async () => {},
      handoff: async () => assert.fail("unexpected handoff"),
      pauseExecution: async () => assert.fail("unexpected budget pause"),
      requestInput: async () => assert.fail("unexpected input"),
      plan: async () => assert.fail("unexpected plan"),
    },
    "Wait once and finish",
    [],
    new AbortController().signal,
    { instructions: [], actions: [] },
  );
  assert.equal(summary, "Completed without premature closeout.");
  assert.equal(actions, 1);
  assert.equal(turn, 2);
});
