import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { resolvePiProvider } from "../providers.ts";
import type { PiModel } from "./model.ts";
import {
  failureMessage,
  httpStatus,
  type ModelFailure,
  providerFailure,
  retryAfter,
  sdkFailure,
} from "./model-errors.ts";

export { type ModelFailure, modelFailureNotice, retryableModelFailure } from "./model-errors.ts";

// Transport adapter only. Pi owns execution; meteredStream owns deadlines,
// cancellation and durable usage receipts. Recovery is scheduled above the SDK,
// with a new reservation for each attempt and unknown fees retained.
export function createWorkbenchModel(
  env: Readonly<Record<string, string | undefined>> = process.env,
): PiModel {
  const { model, visionModel, models, apiKey, compatible } = resolvePiProvider(env);
  return {
    model,
    ...(visionModel && visionModel.id !== model.id ? { visionModel } : {}),
    stream(selected, context, options) {
      const output = createAssistantMessageEventStream();
      let responseStatus: number | undefined;
      let transportFailure: ModelFailure | undefined;
      let retryAfterMs: number | undefined;
      const failure = () =>
        options?.signal?.aborted
          ? providerFailure({ cancelled: true })
          : {
              ...(transportFailure ??
                providerFailure(responseStatus === undefined ? {} : { responseStatus })),
              failureStage:
                responseStatus === undefined ? ("request" as const) : ("response_stream" as const),
              ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
            };
      const end = (detail: ModelFailure) => {
        const error = failureMessage(selected, detail);
        output.push({ type: "error", reason: error.stopReason === "aborted" ? "aborted" : "error", error });
        output.end();
      };
      void (async () => {
        try {
          const source = models.streamSimple(selected, context, {
            ...options,
            apiKey,
            maxRetries: 0,
            timeoutMs: 180000,
            transport: "sse",
            cacheRetention: options?.cacheRetention ?? "none",
            disableContinuation: true,
            // SDK onResponse hooks may omit non-2xx responses. Observe status at
            // fetch, before SDK normalization discards structured HTTP failures.
            // Read only Retry-After; never retain arbitrary headers or payloads.
            fetch: async (input, init) => {
              try {
                const response = await (options?.fetch ?? globalThis.fetch)(input, init);
                responseStatus = httpStatus(response.status);
                retryAfterMs = retryAfter(response.headers.get("retry-after"));
                if (!response.body) return response;
                // Forward bytes without buffering. A body socket failure occurs
                // after fetch resolves, so capture its structured cause here.
                const reader = response.body.getReader();
                const body = new ReadableStream<Uint8Array>({
                  async pull(controller) {
                    try {
                      const part = await reader.read();
                      if (part.done) {
                        controller.close();
                        reader.releaseLock();
                      } else controller.enqueue(part.value);
                    } catch (cause) {
                      transportFailure = providerFailure({
                        cause,
                        ...(responseStatus === undefined ? {} : { responseStatus }),
                      });
                      controller.error(cause);
                      reader.releaseLock();
                    }
                  },
                  async cancel(reason) {
                    await reader.cancel(reason);
                    reader.releaseLock();
                  },
                });
                return new Response(body, {
                  status: response.status,
                  statusText: response.statusText,
                  headers: response.headers,
                });
              } catch (cause) {
                transportFailure = providerFailure({ cause });
                throw cause;
              }
            },
            ...(compatible && compatible.thinking !== "omit"
              ? {
                  onPayload(payload: unknown) {
                    if (!payload || typeof payload !== "object") throw new Error("model_configuration");
                    return { ...payload, enable_thinking: compatible.thinking === "on" };
                  },
                }
              : {}),
          });
          for await (const event of source) {
            if (event.type === "error") {
              end(sdkFailure(event.error, failure()));
              return;
            }
            output.push(event);
            if (event.type === "done") {
              output.end();
              return;
            }
          }
          end({ code: "model_stream_incomplete" });
        } catch (cause) {
          end(
            options?.signal?.aborted || transportFailure || responseStatus !== undefined
              ? failure()
              : providerFailure({ cause }),
          );
        }
      })();
      return output;
    },
  };
}
