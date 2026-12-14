import type { Outbox } from "@pba/contracts/workbench";
import { context, span, validId } from "@pba/diagnostics";

export async function dispatchRun(
  item: Outbox,
  start: (runId: string, trace: { traceId: string; spanId: string }) => Promise<void>,
  delivered: () => Promise<void>,
): Promise<void> {
  const parent =
    item.trace && validId(item.trace.traceId) && validId(item.trace.spanId) ? item.trace : undefined;
  return span("api", "workflow.schedule", { ...parent, runId: item.runId }, async () => {
    const scope = context();
    if (!scope) throw new Error("Missing scheduling context");
    await start(item.runId, { traceId: scope.traceId, spanId: scope.spanId });
    await delivered();
  });
}
