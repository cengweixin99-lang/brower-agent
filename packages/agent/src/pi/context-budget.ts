import { collapseSystemMessages, type TranscriptContext } from "@earendil-works/pi-ai";

const IMAGE_TOKEN_ESTIMATE = 1500;

function stripImagesForEstimate(value: unknown): { stripped: unknown; images: number } {
  let images = 0;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const rec = node as Record<string, unknown>;
      if (rec.type === "image" && typeof rec.data === "string") {
        images++;
        return { type: "image", mimeType: rec.mimeType };
      }
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        const next = walk(v);
        if (next !== v) changed = true;
        out[k] = next;
      }
      return changed ? out : node;
    }
    return node;
  };
  const stripped = walk(value);
  return { stripped, images };
}

// Model-independent conservative estimate, not a tokenizer or billed usage.
// ASCII/code and non-ASCII text have different densities. Keep framing margin.
export function estimateTokens(value: unknown): number {
  const { stripped, images } = stripImagesForEstimate(value);
  const text = JSON.stringify(stripped);
  let ascii = 0,
    other = 0;
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) < 128) ascii++;
    else other += Math.max(1, new TextEncoder().encode(char).length / 2);
  }
  return Math.ceil((ascii / 3 + other) * 1.15) + 256 + images * IMAGE_TOKEN_ESTIMATE;
}
const SOFT_TOKEN_CAP = 24_000;
const TARGET_TOKEN_CAP = 16_000;

export function contextBudget(window: number, maxOutput: number) {
  const output = Math.min(maxOutput, 4096);
  const margin = Math.max(1024, Math.ceil(window / 8));
  const hard = Math.max(1024, window - output - margin);
  return {
    hard,
    soft: Math.min(Math.floor(hard * 0.75), SOFT_TOKEN_CAP),
    target: Math.min(Math.floor(hard * 0.55), TARGET_TOKEN_CAP),
    output,
  };
}
export function contextTokens(context: TranscriptContext, calibration = 1) {
  return Math.ceil(estimateTokens(collapseSystemMessages(context)) * calibration);
}
