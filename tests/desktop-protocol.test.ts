import assert from "node:assert/strict";
import { test } from "node:test";
import { browserUrl } from "../apps/desktop/src/protocol.ts";

test("desktop address accepts public web addresses and searches free text", () => {
  assert.equal(browserUrl(" bing.com "), "https://bing.com/");
  assert.equal(browserUrl("https://example.com/path?q=a"), "https://example.com/path?q=a");
  assert.equal(
    browserUrl("查找苹果官网"),
    `https://www.bing.com/search?q=${encodeURIComponent("查找苹果官网")}`,
  );
  for (const value of [
    "",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,test",
    "https://user:secret@example.com",
  ]) {
    assert.throws(() => browserUrl(value));
  }
});
