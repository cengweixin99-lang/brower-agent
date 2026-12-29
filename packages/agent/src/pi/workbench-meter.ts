import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  type AssistantMessage,
  collapseSystemMessages,
  createAssistantMessageEventStream,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type ModelReservation, type TokenUsage, tokenUsage } from "@pba/contracts/workbench";
import { notify, type StreamDiagnostic } from "./diagnostics.ts";
import { failureMessage } from "./model-errors.ts";
import { boundedStream, type StreamLimits } from "./workbench-stream.ts";

export interface ModelContextMetrics {
  bytes: number;
  systemBytes: number;
  userBytes: number;
  assistantBytes: number;
  toolResultBytes: number;
  messages: number;
  workspaceMessages: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
}
export interface ModelCallPort {
  diagnostic?(id: string, event: StreamDiagnostic): void;
  reserve(request: ModelReservation, metrics?: ModelContextMetrics): Promise<string>;
  dispatch(id: string): Promise<void>;
  settle(id: string, usage: TokenUsage | null, reason: string | null): Promise<void>;
  cancel(id: string): Promise<void>;
}
const IMAGE_RESERVATION_TOKENS = 1500;

function stripImagesForReservation(context: TranscriptContext): { value: unknown; images: number } {
  let images = 0;
  let changed = false;
  const messages = context.messages.map((message) => {
    if (!("content" in message) || !Array.isArray(message.content)) return message;
    let msgChanged = false;
    const content = message.content.map((part) => {
      if (part.type === "image") {
        images++;
        msgChanged = true;
        return { type: "image", mimeType: part.mimeType };
      }
      return part;
    });
    if (!msgChanged) return message;
    changed = true;
    return { ...message, content };
  });
  return { value: changed ? { ...context, messages } : context, images };
}

export function inputReservation(context: TranscriptContext): number {
  const collapsed = collapseSystemMessages(context);
  const { value, images } = stripImagesForReservation(collapsed);
  const utf8Bytes = new TextEncoder().encode(JSON.stringify(value)).length;
  return Math.ceil(utf8Bytes / 2.5) + 1024 + images * IMAGE_RESERVATION_TOKENS;
}
// Only terminal provider usage is measurable. SDK-generated zero placeholders
// (notably timeout/error responses) are not evidence of a free request.
function measured(message: AssistantMessage): TokenUsage | null {
  try {
    const usage = tokenUsage(message.usage);
    return Object.values(usage).some((n) => n > 0) ? usage : null;
  } catch {
    return null;
  }
}
export function meteredStream(stream: StreamFn, calls: ModelCallPort, limits?: StreamLimits): StreamFn {
  return async (model, context, options) => {
    // Pi replays prompt sections and tool additions/removals in order. Use its
    // canonical provider view so repeated tool declarations from resumed segments
    // neither inflate the wire request nor its conservative reservation.
    const providerContext = collapseSystemMessages(context);
    // Conservative reservation, NOT a tokenizer or a reported usage value.
    // The serialized context already includes system text and the full tool schemas.
    // Scale canonical UTF-8 bytes conservatively (bytes / 2.5) plus framing overhead.
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    const contextBytes = bytes(providerContext);
    const inputTokens = inputReservation(context);
    const outputTokens = Math.min(options?.maxTokens ?? model.maxTokens, model.maxTokens, 4096);
    const metrics: ModelContextMetrics = {
      bytes: contextBytes,
      systemBytes: 0,
      userBytes: 0,
      assistantBytes: 0,
      toolResultBytes: 0,
      messages: providerContext.messages.length,
      workspaceMessages: 0,
      estimatedInputTokens: inputTokens,
      estimatedOutputTokens: outputTokens,
    };
    for (const message of providerContext.messages) {
      const size = bytes(message);
      if (message.role === "system") metrics.systemBytes += size;
      else if (message.role === "assistant") metrics.assistantBytes += size;
      else if (message.role === "toolResult") metrics.toolResultBytes += size;
      else if (message.role === "user") {
        metrics.userBytes += size;
        if (typeof message.content === "string" && message.content.startsWith("Current workspace:\n"))
          metrics.workspaceMessages++;
      }
    }
    const id = await calls.reserve(
      { provider: model.provider, model: model.id, inputTokens, outputTokens },
      metrics,
    );
    if (options?.signal?.aborted) {
      await calls.cancel(id);
      options.signal.throwIfAborted();
    }
    // The durable dispatch barrier precedes the provider call. A lost DB ack
    // cannot cause a second dispatch; recovery conservatively holds its budget.
    await calls.dispatch(id);
    const bounded = boundedStream(stream, limits, (event) =>
      notify(
        calls.diagnostic ? (value: StreamDiagnostic) => calls.diagnostic?.(id, value) : undefined,
        event,
      ),
    );
    const output = createAssistantMessageEventStream();
    void (async () => {
      try {
        const input = await bounded(model, providerContext, { ...options, maxTokens: outputTokens });
        for await (const event of input) {
          if (event.type === "done" || event.type === "error") {
            const usage = event.type === "done" ? measured(event.message) : null;
            // Never release executable tool calls before persisting the receipt.
            await calls.settle(
              id,
              usage,
              usage ? null : event.type === "error" ? "provider_interrupted" : "usage_missing",
            );
            output.push(event);
            output.end();
            return;
          }
          output.push(event);
        }
        throw new Error("model_stream_incomplete");
      } catch {
        // Durable-port failures are additionally propagated by the activity and
        // trigger fenced recovery. Partial model content cannot execute tools.
        try {
          await calls.settle(id, null, "stream_or_receipt_interrupted");
        } catch {
          /* keep durable dispatch */
        }
        output.push({
          type: "error",
          reason: "error",
          error: failureMessage(model, { code: "model_stream_receipt_failed" }),
        });
        output.end();
      }
    })();
    return output;
  };
}
