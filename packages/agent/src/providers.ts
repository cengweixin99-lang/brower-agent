import { createModels } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  compatibleConfiguration,
  compatibleProvider,
  modelKeyName,
  resolveVisionModelId,
} from "./compatible-provider.ts";

export { resolveVisionModelId } from "./compatible-provider.ts";

// Local provider construction. Pi Agent Core owns the execution loop.
export function resolvePiProvider(env: Readonly<Record<string, string | undefined>>) {
  if (env.PBA_MODEL_MODE !== "pi" || env.PBA_ALLOW_MODEL_CALLS !== "true")
    throw new Error("model_configuration");
  const provider = env.PBA_MODEL_PROVIDER;
  const modelId = env.PBA_MODEL_ID;
  const keyName = modelKeyName(env);
  const apiKey = keyName ? env[keyName] : undefined;
  if (!modelId || !apiKey?.trim() || !keyName) throw new Error("model_configuration");
  const visionModelId = resolveVisionModelId(env);
  if (!visionModelId) throw new Error("model_configuration");
  const models = createModels();
  const compatible =
    provider === "dashscope" || provider === "openai-compatible" ? compatibleConfiguration(env) : undefined;
  models.setProvider(
    compatible
      ? compatibleProvider(compatible, keyName)
      : provider === "openai"
        ? openaiProvider()
        : anthropicProvider(),
  );
  const model = models.getModel(provider ?? "", modelId);
  if (!model) throw new Error("model_configuration");
  const visionModel = visionModelId === modelId ? model : models.getModel(provider ?? "", visionModelId);
  if (!visionModel) throw new Error("model_configuration");
  return { models, model, visionModel, apiKey, compatible };
}
