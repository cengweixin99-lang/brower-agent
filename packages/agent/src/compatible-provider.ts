import { createProvider, envApiKeyAuth, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

type Environment = Readonly<Record<string, string | undefined>>;
export const dashscopeBaseUrl = "https://dashscope.aliyuncs.com/compatible-mode/v1";
export function modelKeyName(env: Environment): string | null {
  if (env.PBA_MODEL_PROVIDER === "openai-compatible") return "PBA_MODEL_API_KEY";
  if (env.PBA_MODEL_PROVIDER === "dashscope")
    return env.PBA_MODEL_API_KEY?.trim() ? "PBA_MODEL_API_KEY" : "DASHSCOPE_API_KEY";
  if (env.PBA_MODEL_PROVIDER === "openai") return "OPENAI_API_KEY";
  if (env.PBA_MODEL_PROVIDER === "anthropic") return "ANTHROPIC_API_KEY";
  return null;
}
function choice<T extends string>(value: string | undefined, choices: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  const selected = choices.find((item) => item === value);
  if (selected === undefined) throw new Error("model_configuration");
  return selected;
}
function bound(value: string | undefined, fallback: number, minimum: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new Error("model_configuration");
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > 1_000_000)
    throw new Error("model_configuration");
  return number;
}
function isSafeModelId(value: string | undefined): value is string {
  return Boolean(value && value.length <= 200 && !/[\s\p{Cc}]/u.test(value));
}
export function resolveVisionModelId(env: Environment): string | null {
  const primary = env.PBA_MODEL_ID;
  if (!isSafeModelId(primary)) return null;
  const raw = env.PBA_VISION_MODEL_ID;
  if (raw === undefined || raw === "") return primary;
  if (!isSafeModelId(raw)) throw new Error("model_configuration");
  return raw;
}
export function compatibleConfiguration(env: Environment) {
  const provider = env.PBA_MODEL_PROVIDER;
  if (provider !== "openai-compatible" && provider !== "dashscope") throw new Error("model_configuration");
  const modelId = env.PBA_MODEL_ID;
  if (!isSafeModelId(modelId)) throw new Error("model_configuration");
  const visionModelId = resolveVisionModelId(env) ?? modelId;
  let url: URL;
  try {
    url = new URL(env.PBA_MODEL_BASE_URL ?? (provider === "dashscope" ? dashscopeBaseUrl : ""));
  } catch {
    throw new Error("model_configuration");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && local)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /\/(chat\/completions|responses)\/?$/.test(url.pathname)
  )
    throw new Error("model_configuration");
  const contextWindow = bound(env.PBA_MODEL_CONTEXT_WINDOW, 128000, 8192);
  const maxOutputTokens = bound(env.PBA_MODEL_MAX_OUTPUT_TOKENS, 4096, 2048);
  if (maxOutputTokens >= contextWindow) throw new Error("model_configuration");
  return {
    provider,
    modelId,
    visionModelId,
    baseUrl: url.href.replace(/\/+$/, ""),
    contextWindow,
    maxOutputTokens,
    thinking: choice(
      env.PBA_MODEL_THINKING,
      ["omit", "off", "on"],
      provider === "dashscope" ? "off" : "omit",
    ),
    maxTokensField: choice(
      env.PBA_MODEL_MAX_TOKENS_FIELD,
      ["max_tokens", "max_completion_tokens"],
      "max_tokens",
    ),
    streamUsage: choice(env.PBA_MODEL_STREAM_USAGE, ["true", "false"], "true") === "true",
    vision: choice(env.PBA_MODEL_VISION, ["true", "false"], "true") === "true",
    promptCacheKey: choice(env.PBA_MODEL_PROMPT_CACHE_KEY, ["auto", "enabled", "off"], "auto"),
  };
}
export type CompatibleConfiguration = ReturnType<typeof compatibleConfiguration>;
export function compatibleProvider(config: CompatibleConfiguration, keyName: string) {
  const compat: NonNullable<Model<"openai-completions">["compat"]> = {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
    supportsUsageInStreaming: config.streamUsage,
    maxTokensField: config.maxTokensField,
    ...(config.promptCacheKey === "enabled"
      ? { promptCacheKeyMode: "enabled" as const }
      : config.promptCacheKey === "off"
        ? { promptCacheKeyMode: "disabled" as const }
        : {}),
  };
  const model: Model<"openai-completions"> = {
    id: config.modelId,
    name: config.modelId,
    provider: config.provider,
    api: "openai-completions",
    baseUrl: config.baseUrl,
    reasoning: false,
    input: config.vision ? ["text", "image"] : ["text"],
    contextWindow: config.contextWindow,
    maxTokens: config.maxOutputTokens,
    // Required SDK metadata; unused for billing, and never reported as evidence of free calls.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat,
  };
  const models: Model<"openai-completions">[] = [model];
  if (config.visionModelId !== config.modelId) {
    models.push({
      ...model,
      id: config.visionModelId,
      name: config.visionModelId,
      input: ["text", "image"],
    });
  }
  return createProvider({
    id: config.provider,
    baseUrl: config.baseUrl,
    auth: { apiKey: envApiKeyAuth("Model API key", [keyName]) },
    models,
    api: openAICompletionsApi(),
  });
}
