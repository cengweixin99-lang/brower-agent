import type { ModelFailure } from "./model-errors.ts";

// Diagnostic port only: the agent never imports a log sink, database or browser.
export interface AgentDiagnostic {
  stage:
    | "context.prepared"
    | "tool.started"
    | "tool.completed"
    | "tool.failed"
    | "tool.blocked"
    | "budget.observed";
  reason?: "multiple_tools" | "final_request_reserved";
  remainingRequests?: number;
  toolCallId?: string;
  tool?: string;
  observationId?: string;
  characters?: number;
  estimatedTokens?: number;
  inputLimit?: number;
  summaryVersion?: number;
  elements?: number;
  truncated?: boolean;
  isError?: boolean;
  waiting?: boolean;
}
export interface StreamDiagnostic extends Partial<ModelFailure> {
  phase: "started" | "first_event" | "first_output" | "completed" | "failed" | "cancelled";
  elapsedMs: number;
}
export function notify<T>(listener: ((event: T) => void) | undefined, event: T): void {
  try {
    listener?.(event);
  } catch {
    /* Observability must not affect execution. */
  }
}
