import assert from "node:assert/strict";
import { test } from "node:test";
import { type ObservationSnapshot, parseObservationSnapshot } from "./index.ts";
import { ContractError } from "./validation.ts";

const snapshot: ObservationSnapshot = {
  sequence: 1,
  truncated: false,
  frames: [
    { frameId: "root", parentFrameId: null, documentId: "doc", url: "https://example.com/" },
    { frameId: "child", parentFrameId: "root", documentId: "child-doc", url: "about:srcdoc" },
  ],
  observation: {
    protocolVersion: 1,
    workspaceId: "local",
    runId: "run",
    sessionId: "session",
    executionEpoch: 1,
    tabId: "tab",
    observationId: "observation",
    documentId: "doc",
    capturedAt: 100,
    url: "https://example.com/",
    title: "Page",
    text: "Visible text",
    screenshotArtifactId: "artifact",
    elements: [{ elementId: "element-0", frameId: "child", role: "button", name: "Save" }],
  },
};
test("observation frame trees and element references are validated without breaking base DTOs", () => {
  assert.deepEqual(parseObservationSnapshot(snapshot), snapshot);
  for (const invalid of [
    { ...snapshot, sequence: 0 },
    { ...snapshot, truncated: "false" },
    { ...snapshot, frames: [] },
    { ...snapshot, frames: [...snapshot.frames, snapshot.frames[1]] },
    { ...snapshot, frames: [...snapshot.frames].reverse() },
    { ...snapshot, frames: [{ ...snapshot.frames[0], documentId: "different" }] },
    { ...snapshot, frames: [{ ...snapshot.frames[0], url: "https://wrong.example/" }] },
    {
      ...snapshot,
      observation: {
        ...snapshot.observation,
        elements: [{ elementId: "x", frameId: "missing", role: "button", name: "x" }],
      },
    },
  ])
    assert.throws(() => parseObservationSnapshot(invalid), ContractError);
});
