import { modelKeyName } from "./compatible-provider.ts";
import { resolvePiProvider } from "./providers.ts";

// Static validation only: never stream, discover providers or refresh credentials.
export function inspectModelConfiguration(env: Readonly<Record<string, string | undefined>> = process.env) {
  const keyName = modelKeyName(env);
  const keyConfigured = Boolean(keyName && env[keyName]?.trim());
  const callsEnabled = env.PBA_MODEL_MODE === "pi" && env.PBA_ALLOW_MODEL_CALLS === "true";
  try {
    const { model, compatible } = resolvePiProvider({
      ...env,
      PBA_MODEL_MODE: "pi",
      PBA_ALLOW_MODEL_CALLS: "true",
      ...(keyName ? { [keyName]: env[keyName]?.trim() || "offline-inspection-only" } : {}),
    });
    return {
      ready: callsEnabled && keyConfigured,
      configurationValid: true,
      provider: model.provider,
      modelId: model.id,
      baseUrl: compatible?.baseUrl ?? null,
      keyName,
      keyConfigured,
      callsEnabled,
      reason: !callsEnabled ? "disabled" : keyConfigured ? null : "configuration_required",
    };
  } catch {
    return {
      ready: false,
      configurationValid: false,
      provider: null,
      modelId: null,
      baseUrl: null,
      keyName,
      keyConfigured,
      callsEnabled,
      reason: callsEnabled ? "configuration_required" : "disabled",
    };
  }
}
