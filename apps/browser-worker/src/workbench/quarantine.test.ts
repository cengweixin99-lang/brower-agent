import assert from "node:assert/strict";
import { test } from "node:test";
import type { Browser, Page } from "@pba/browser/workbench";
import type { BrowserAction } from "@pba/contracts/workbench";
import { WorkspacePages } from "./pages.ts";
import { requiresQuarantine } from "./server.ts";

const target = {
  observationId: "obs-1",
  documentId: "doc-1",
  frameId: "frame-1",
  elementId: "el-1",
};

test("requiresQuarantine exempts ordinary L0/L1 allow UI actions and enforces quarantine on high-impact or irreversible actions", () => {
  const ordinaryActions: { request: BrowserAction; level: "L0" | "L1" }[] = [
    { request: { type: "set_checked", target, checked: true }, level: "L1" },
    { request: { type: "select_option", target, text: "256GB" }, level: "L1" },
    { request: { type: "fill", target, text: "iPhone 18 Pro Max" }, level: "L1" },
    { request: { type: "click", target }, level: "L0" },
    { request: { type: "click", target }, level: "L1" },
  ];

  for (const { request, level } of ordinaryActions) {
    assert.equal(
      requiresQuarantine({
        request,
        permission: { level, decision: "allow", reason: "ordinary UI control" },
      }),
      false,
      `${request.type} (${level} allow) should not quarantine on browser error`,
    );
  }

  // Irreversible external side-effect action types must ALWAYS quarantine even when L1 allow.
  const irreversible: BrowserAction[] = [
    { type: "submit_application", target },
    { type: "upload_file", target, fileId: "resume-1" },
    { type: "chat_send", turnId: "turn-1", text: "hello" },
  ];
  for (const request of irreversible) {
    assert.equal(
      requiresQuarantine({
        request,
        permission: { level: "L1", decision: "allow", reason: "authorized" },
      }),
      true,
      `${request.type} must always quarantine on unknown post-dispatch outcome`,
    );
  }

  // L2/L3, confirm/manual, or missing permission must ALWAYS quarantine.
  assert.equal(
    requiresQuarantine({
      request: { type: "click", target },
      permission: { level: "L2", decision: "confirm", reason: "submit or unknown effect" },
    }),
    true,
  );
  assert.equal(
    requiresQuarantine({
      request: { type: "fill", target, text: "ambiguous" },
      permission: { level: "L1", decision: "confirm", reason: "unverified field" },
    }),
    true,
  );
  assert.equal(
    requiresQuarantine({
      request: { type: "click", target },
      permission: { level: "L3", decision: "manual", reason: "payment" },
    }),
    true,
  );
  assert.equal(
    requiresQuarantine({
      request: { type: "click", target },
      permission: null,
    }),
    true,
  );
});

test("WorkspacePages.target caches targetIds, checks newest pages first, and never deadlocks on a hung tab", async () => {
  const pages = new WorkspacePages("/tmp/pba-target-test", []);
  let probesA = 0;
  let probesHung = 0;
  let probesNewest = 0;

  const makePage = (id: string, mode: "normal" | "hung", onProbe: () => void): Page => {
    const context = {
      newCDPSession: async () => {
        onProbe();
        if (mode === "hung") return new Promise<never>(() => {});
        return {
          send: async () => ({ targetInfo: { targetId: id } }),
          detach: async () => {},
        };
      },
    };
    return {
      isClosed: () => false,
      context: () => context,
    } as unknown as Page;
  };

  const pageA = makePage("target-a", "normal", () => {
    probesA++;
  });
  const hungPage = makePage("target-hung", "hung", () => {
    probesHung++;
  });
  const newestPage = makePage("target-newest", "normal", () => {
    probesNewest++;
  });

  pages.browser = {
    contexts: () => [{ pages: () => [pageA, hungPage, newestPage] }],
  } as unknown as Browser;

  // Newest tab resolves immediately without touching the hung tab at all.
  const foundNewest = await pages.target("target-newest");
  assert.equal(foundNewest, newestPage);
  assert.equal(probesNewest, 1);
  assert.equal(probesHung, 0);

  // Second lookup hits WeakMap cache with zero CDP calls.
  assert.equal(await pages.target("target-newest"), newestPage);
  assert.equal(probesNewest, 1);

  // Looking up an older tab behind a hung tab times out the hung probe and resolves pageA cleanly.
  const foundA = await pages.target("target-a");
  assert.equal(foundA, pageA);
  assert.equal(probesHung, 1);
  assert.equal(probesA, 1);
});
