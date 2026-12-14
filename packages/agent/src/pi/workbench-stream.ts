import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

import { notify, type StreamDiagnostic } from "./diagnostics.ts";
import { failureMessage, type ModelFailure, streamFailure } from "./model-errors.ts";

export interface StreamLimits {
  firstEventMs: number;
  idleMs: number;
  totalMs: number;
}

// Pi owns the loop; this adapter only bounds one provider stream. A timed-out
// request is aborted, never automatically retried. Late tool calls are discarded.
// First-event includes connection establishment: Pi does not expose DNS/TLS timing.
export function boundedStream(
  stream: StreamFn,
  limits: StreamLimits = {
    firstEventMs: 60000,
    idleMs: 30000,
    totalMs: 180000,
  },
  diagnostic?: (event: StreamDiagnostic) => void,
): StreamFn {
  return (model, context, options) => {
    const output = createAssistantMessageEventStream();
    const controller = new AbortController();
    let closed = false;
    let first = true;
    let firstOutput = true;
    const start = performance.now();
    const report = (phase: StreamDiagnostic["phase"], failure?: ModelFailure) =>
      notify(diagnostic, {
        phase,
        elapsedMs: Math.round(performance.now() - start),
        ...failure,
      });
    report("started");
    const cleanup = () => {
      closed = true;
      clearTimeout(idle);
      clearTimeout(total);
      options?.signal?.removeEventListener("abort", cancel);
    };
    const fail = (code: ModelFailure["code"], reason: "error" | "aborted" = "error") => {
      if (closed) return;
      cleanup();
      report(reason === "aborted" ? "cancelled" : "failed", { code });
      controller.abort();
      output.push({ type: "error", reason, error: failureMessage(model, { code }) });
      output.end();
    };
    const cancel = () => fail("model_cancelled", "aborted");
    let idle = setTimeout(() => fail("model_timeout:first_event"), limits.firstEventMs);
    const total = setTimeout(() => fail("model_timeout:total"), limits.totalMs);
    options?.signal?.addEventListener("abort", cancel, { once: true });
    if (options?.signal?.aborted) cancel();
    void (async () => {
      try {
        if (closed) return;
        const input = await stream(model, context, { ...options, signal: controller.signal });
        for await (const event of input) {
          if (closed) break;
          clearTimeout(idle);
          if (first) {
            first = false;
            report("first_event");
          }
          if (firstOutput && ["text_delta", "thinking_delta", "toolcall_delta"].includes(event.type)) {
            firstOutput = false;
            report("first_output");
          }
          if (event.type === "error") {
            const failure = streamFailure(event.error);
            const error = failureMessage(model, failure);
            cleanup();
            report(error.stopReason === "aborted" ? "cancelled" : "failed", failure);
            controller.abort();
            // Never propagate provider text, partial tool arguments or usage placeholders.
            output.push({
              type: "error",
              reason: error.stopReason === "aborted" ? "aborted" : "error",
              error,
            });
            output.end();
            return;
          }
          output.push(event);
          if (event.type === "done") {
            cleanup();
            report("completed");
            output.end();
            return;
          }
          idle = setTimeout(() => fail("model_timeout:idle"), limits.idleMs);
        }
        if (!closed) fail("model_stream_incomplete");
      } catch {
        fail("model_stream_error");
      }
    })();
    return output;
  };
}
