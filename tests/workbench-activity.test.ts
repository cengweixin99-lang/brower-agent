import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRunActivity, visitedHosts } from "../apps/web/src/workbench/activity-model.ts";
import type { Action } from "../packages/contracts/src/workbench/index.ts";

function makeAction(partial: Partial<Action> & Pick<Action, "id" | "request">): Action {
  return {
    workspaceId: "w",
    runId: "r1",
    sessionId: "s1",
    toolCallId: `tc-${partial.id}`,
    epoch: 1,
    phase: "settled",
    outcome: "succeeded",
    result: null,
    binding: null,
    permission: null,
    instructionSequence: 1,
    continuation: null,
    replyPending: false,
    ...partial,
  };
}

test("buildRunActivity formats search URLs, merges consecutive read_page chunks, and ignores child actions", () => {
  const actions: Action[] = [
    makeAction({
      id: "a1",
      request: { type: "navigate", url: "https://cn.bing.com/search?q=photography+portfolio" },
    }),
    makeAction({
      id: "a2",
      request: { type: "read_page", offset: 0, url: "https://www.awwwards.com/websites/photography/" },
      result: JSON.stringify({
        kind: "article_chunk",
        url: "https://www.awwwards.com/websites/photography/",
        title: "Best Photography websites",
        total: 3000,
      }),
    }),
    makeAction({
      id: "a3",
      request: { type: "read_page", offset: 1500 },
      result: JSON.stringify({
        kind: "article_chunk",
        url: "https://www.awwwards.com/websites/photography/",
        title: "Best Photography websites",
        total: 3000,
      }),
    }),
    makeAction({
      id: "a4",
      parentId: "a3",
      request: {
        type: "fill",
        target: { observationId: "o", documentId: "d", frameId: "f", elementId: "e" },
        text: "x",
      },
    }),
    makeAction({
      id: "a5",
      phase: "dispatching",
      outcome: null,
      request: {
        type: "click",
        target: { observationId: "o", documentId: "d", frameId: "f", elementId: "e" },
      },
      binding: {
        url: "https://dribbble.com/tags/photography",
        profileId: "p1",
        documentId: "d",
        fingerprint: "fp",
        label: "Next page",
        preview: "",
      },
    }),
    makeAction({
      id: "other-run",
      runId: "r2",
      request: { type: "navigate", url: "https://example.com/" },
    }),
  ];

  const steps = buildRunActivity(actions, "r1");
  assert.equal(steps.length, 3);
  assert.equal(steps[0]?.label, "搜索「photography portfolio」");
  assert.equal(steps[0]?.status, "done");
  assert.equal(steps[1]?.label, "阅读 Best Photography websites");
  assert.equal(steps[1]?.chunks, 2);
  assert.equal(steps[2]?.label, "点击「Next page」");
  assert.equal(steps[2]?.status, "running");
  assert.deepEqual(visitedHosts(steps), ["awwwards.com", "dribbble.com"]);
});
