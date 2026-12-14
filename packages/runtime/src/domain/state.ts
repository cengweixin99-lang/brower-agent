import { type ControlLease, type Run, type RunStatus, RuntimeError } from "@pba/contracts/workbench";

const edges: Record<RunStatus, readonly RunStatus[]> = {
  queued: ["running", "interrupting", "stopped", "failed"],
  running: ["interrupting", "suspended", "completed", "failed"],
  interrupting: ["queued", "stopped", "suspended"],
  suspended: ["queued", "interrupting", "stopped", "failed"],
  completed: [],
  failed: [],
  stopped: [],
};
export function terminal(status: RunStatus): boolean {
  return ["completed", "failed", "stopped"].includes(status);
}
export function transition(run: Run, status: RunStatus): void {
  if (run.status === status) return;
  if (!edges[run.status].includes(status)) throw new RuntimeError("invalid_transition");
  run.status = status;
}
export function assertExecution(run: Run, lease: ControlLease, epoch: number): void {
  if (
    run.status !== "running" ||
    lease.state !== "agent" ||
    lease.runId !== run.id ||
    lease.epoch !== epoch ||
    run.epoch !== epoch
  )
    throw new RuntimeError("execution_revoked");
}
