import { createModels } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { inspectModelConfiguration } from "../src/configuration.ts";

// Static catalog/configuration only. Never discover providers, refresh tokens or complete prompts.
if (process.argv.includes("--list")) {
  const models = createModels();
  models.setProvider(openaiProvider());
  models.setProvider(anthropicProvider());

  console.log(
    JSON.stringify(
      {
        builtinModels: models.getModels().map((model) => ({ provider: model.provider, modelId: model.id })),
        compatible: {
          providers: ["openai-compatible", "dashscope"],
          modelId: "Any configured Model ID; no catalog registration required",
        },
      },
      null,
      2,
    ),
  );
} else {
  const status = inspectModelConfiguration();
  console.log(
    JSON.stringify(
      {
        ...status,
        providerRequests: 0,
      },
      null,
      2,
    ),
  );
  if (!status.ready) process.exitCode = 1;
}
