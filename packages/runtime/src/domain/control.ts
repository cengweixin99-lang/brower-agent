import type { ControlLease, ConversationView, Execution, Run, RunControl } from "@pba/contracts/workbench";
import { RuntimeError } from "@pba/contracts/workbench";
import { terminal, transition } from "./state.ts";

export function allowedControls(
  run: Run | undefined,
  lease: ControlLease,
): ConversationView["allowedCommands"] {
  if (!run || terminal(run.status)) return ["message"];
  if (run.status === "queued" && lease.runId && lease.runId !== run.id) return ["message", "stop"];
  if (run.status === "interrupting") return ["message", "stop"];
  if (lease.state === "quarantined") return ["message", "handoff", "stop"];
  if (run.status === "suspended")
    return run.reason === "input"
      ? ["message", "handoff", "stop"]
      : ["paused", "context", "model_error", "budget", "no_progress"].includes(run.reason ?? "")
        ? ["message", "resume", "handoff", "stop"]
        : run.reason === "handoff"
          ? ["message", "resume", "stop"]
          : ["message", "stop"];
  return ["message", "pause", "handoff", "stop"];
}

// Revocation is durable immediately. Only the gateway, after draining its input
// lane, may acknowledge this intent and grant human/agent control again.
export function revoke(e: Execution, control: RunControl | "steer"): void {
  if (control !== "steer" && !allowedControls(e.run, e.lease).includes(control))
    throw new RuntimeError("command_not_available");
  if (e.run.control === "stop") return;
  transition(e.run, "interrupting");
  e.run.control = control;
  e.lease.epoch++;
  e.lease.state = "revoking";
  e.lease.runId = e.run.id;
}
