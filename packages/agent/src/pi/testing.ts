import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type JsonObject,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { PiModel } from "./model.ts";

export type MockPiReply = { tool: string; args: JsonObject } | { text: string } | { error: string };
// Native Pi faux provider: test responses contain tool-call blocks, never legacy decision JSON.
export function createMockPiModel(
  respond: (context: TranscriptContext, signal?: AbortSignal) => MockPiReply | Promise<MockPiReply>,
): PiModel {
  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "pi-browser-test", contextWindow: 100_000, maxTokens: 4096 }] });
  const response = async (context: TranscriptContext, options?: { signal?: AbortSignal }) => {
    const reply = await respond(context, options?.signal);
    const message =
      "tool" in reply
        ? fauxAssistantMessage(fauxToolCall(reply.tool, reply.args), { stopReason: "toolUse" })
        : "error" in reply
          ? fauxAssistantMessage("", { stopReason: "error", errorMessage: reply.error })
          : fauxAssistantMessage(reply.text);
    message.usage = {
      input: 100,
      output: 100,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 200,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    return message;
  };
  faux.setResponses(Array.from({ length: 100 }, () => response));
  models.setProvider(faux.provider);
  return { model: faux.getModel(), stream: models.streamSimple.bind(models) };
}
