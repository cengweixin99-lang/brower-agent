import assert from "node:assert/strict";
import { test } from "node:test";
import { compatibleConfiguration, resolveVisionModelId } from "./compatible-provider.ts";
import { inspectModelConfiguration } from "./configuration.ts";
import { resolvePiProvider } from "./providers.ts";

test("offline configuration inspection validates custom models without enabling calls or exposing keys", () => {
  const config = {
    PBA_MODEL_PROVIDER: "openai-compatible",
    PBA_MODEL_BASE_URL: "https://example.com/v1",
    PBA_MODEL_ID: "custom-model",
  };
  const missing = inspectModelConfiguration(config);
  assert.equal(missing.configurationValid, true);
  assert.equal(missing.ready, false);
  assert.equal(missing.keyConfigured, false);
  const enabled = inspectModelConfiguration({
    ...config,
    PBA_MODEL_MODE: "pi",
    PBA_ALLOW_MODEL_CALLS: "true",
    PBA_MODEL_API_KEY: "secret-sentinel",
  });
  assert.equal(enabled.ready, true);
  assert.doesNotMatch(JSON.stringify(enabled), /secret-sentinel/);
  assert.equal(
    inspectModelConfiguration({ ...config, PBA_MODEL_BASE_URL: "https://example.com/v1/chat/completions" })
      .configurationValid,
    false,
  );
});

test("PBA_MODEL_PROMPT_CACHE_KEY validates choices and maps to pi-ai compat promptCacheKeyMode", () => {
  const base = {
    PBA_MODEL_PROVIDER: "openai-compatible",
    PBA_MODEL_BASE_URL: "https://example.com/v1",
    PBA_MODEL_ID: "custom-model",
  };
  const resolveCompat = (env: Readonly<Record<string, string | undefined>>) =>
    resolvePiProvider({
      ...base,
      PBA_MODEL_MODE: "pi",
      PBA_ALLOW_MODEL_CALLS: "true",
      PBA_MODEL_API_KEY: "offline-test-key",
      ...env,
    }).model.compat as { promptCacheKeyMode?: string } | undefined;

  const defaultCfg = compatibleConfiguration(base);
  assert.equal(defaultCfg.promptCacheKey, "auto");
  assert.equal(resolveCompat({})?.promptCacheKeyMode, undefined);

  const autoCfg = compatibleConfiguration({ ...base, PBA_MODEL_PROMPT_CACHE_KEY: "auto" });
  assert.equal(autoCfg.promptCacheKey, "auto");
  assert.equal(resolveCompat({ PBA_MODEL_PROMPT_CACHE_KEY: "auto" })?.promptCacheKeyMode, undefined);
  assert.equal(
    inspectModelConfiguration({ ...base, PBA_MODEL_PROMPT_CACHE_KEY: "auto" }).configurationValid,
    true,
  );

  const enabledCfg = compatibleConfiguration({ ...base, PBA_MODEL_PROMPT_CACHE_KEY: "enabled" });
  assert.equal(enabledCfg.promptCacheKey, "enabled");
  assert.equal(resolveCompat({ PBA_MODEL_PROMPT_CACHE_KEY: "enabled" })?.promptCacheKeyMode, "enabled");
  assert.equal(
    inspectModelConfiguration({ ...base, PBA_MODEL_PROMPT_CACHE_KEY: "enabled" }).configurationValid,
    true,
  );

  const offCfg = compatibleConfiguration({ ...base, PBA_MODEL_PROMPT_CACHE_KEY: "off" });
  assert.equal(offCfg.promptCacheKey, "off");
  assert.equal(resolveCompat({ PBA_MODEL_PROMPT_CACHE_KEY: "off" })?.promptCacheKeyMode, "disabled");
  assert.equal(
    inspectModelConfiguration({ ...base, PBA_MODEL_PROMPT_CACHE_KEY: "off" }).configurationValid,
    true,
  );

  for (const invalid of ["disabled", "true", "false", "", "invalid"]) {
    assert.throws(
      () => compatibleConfiguration({ ...base, PBA_MODEL_PROMPT_CACHE_KEY: invalid }),
      /model_configuration/,
    );
    assert.equal(
      inspectModelConfiguration({ ...base, PBA_MODEL_PROMPT_CACHE_KEY: invalid }).configurationValid,
      false,
    );
  }
});

test("PBA_VISION_MODEL_ID falls back to primary modelId, wires escalation model, and rejects invalid IDs", () => {
  const base = {
    PBA_MODEL_PROVIDER: "openai-compatible",
    PBA_MODEL_BASE_URL: "https://example.com/v1",
    PBA_MODEL_ID: "qwen-plus",
  };
  const piBase = {
    ...base,
    PBA_MODEL_MODE: "pi",
    PBA_ALLOW_MODEL_CALLS: "true",
    PBA_MODEL_API_KEY: "offline-test-key",
  };

  assert.equal(resolveVisionModelId(base), "qwen-plus");
  assert.equal(compatibleConfiguration(base).visionModelId, "qwen-plus");
  assert.equal(resolvePiProvider(piBase).visionModel.id, "qwen-plus");

  // Empty string clears escalation and falls back to primary modelId.
  assert.equal(resolveVisionModelId({ ...base, PBA_VISION_MODEL_ID: "" }), "qwen-plus");
  assert.equal(compatibleConfiguration({ ...base, PBA_VISION_MODEL_ID: "" }).visionModelId, "qwen-plus");
  assert.equal(resolvePiProvider({ ...piBase, PBA_VISION_MODEL_ID: "" }).visionModel.id, "qwen-plus");

  // Explicit valid vision escalation model registers alongside primary with image input enabled.
  const escalatedEnv = { ...piBase, PBA_VISION_MODEL_ID: "qwen-vl-max", PBA_MODEL_VISION: "false" };
  assert.equal(resolveVisionModelId(escalatedEnv), "qwen-vl-max");
  assert.equal(compatibleConfiguration(escalatedEnv).visionModelId, "qwen-vl-max");
  const resolved = resolvePiProvider(escalatedEnv);
  assert.equal(resolved.model.id, "qwen-plus");
  assert.deepEqual(resolved.model.input, ["text"]);
  assert.equal(resolved.visionModel.id, "qwen-vl-max");
  assert.deepEqual(resolved.visionModel.input, ["text", "image"]);
  assert.equal(inspectModelConfiguration(escalatedEnv).configurationValid, true);

  for (const invalid of ["bad model", "qwen\nvl", "   ", "m".repeat(201)]) {
    assert.throws(
      () => resolveVisionModelId({ ...base, PBA_VISION_MODEL_ID: invalid }),
      /model_configuration/,
    );
    assert.throws(
      () => compatibleConfiguration({ ...base, PBA_VISION_MODEL_ID: invalid }),
      /model_configuration/,
    );
    assert.equal(
      inspectModelConfiguration({ ...base, PBA_VISION_MODEL_ID: invalid }).configurationValid,
      false,
    );
  }
});
