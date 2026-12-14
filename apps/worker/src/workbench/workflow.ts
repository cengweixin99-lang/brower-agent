import { continueAsNew, proxyActivities, sleep } from "@temporalio/workflow";

interface TraceCarrier {
  traceId: string;
  spanId: string;
}
const activity = proxyActivities<{
  executeWorkbenchRun(
    runId: string,
    trace?: TraceCarrier,
  ): Promise<"queued" | "end" | { retryAfterMs: number }>;
}>({
  // One activity hosts an entire Pi execution segment, not one model request.
  // Pi permits at most 64 requests per segment; each stream can take 180s.
  // Five hours leaves room for bounded observations, tools and durable barriers.
  // This is a scheduling ceiling, not extra model budget. Heartbeats still detect
  // a dead worker in ten seconds; approvals/handoff return from the activity.
  startToCloseTimeout: "5 hours",
  heartbeatTimeout: "10 seconds",
  retry: { initialInterval: "1 second", maximumInterval: "10 seconds" },
});
// Scheduling only; Pi owns all model/tool iterations inside the activity.
export async function conversationRun(runId: string, trace?: TraceCarrier): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const result = await activity.executeWorkbenchRun(runId, trace);
    if (result === "end") return;
    await sleep(typeof result === "object" ? Math.max(1, Math.min(60000, result.retryAfterMs)) : 500);
  }
  await continueAsNew<typeof conversationRun>(runId, trace);
}
