import assert from "node:assert/strict";
import { test } from "node:test";
import { parseInline, parseMarkdown, safeHref } from "../apps/web/src/workbench/markdown-parser.ts";

test("safeHref allows only http and https URLs", () => {
  assert.equal(safeHref("https://example.com/docs?q=1"), "https://example.com/docs?q=1");
  assert.equal(safeHref("http://127.0.0.1:5175/page"), "http://127.0.0.1:5175/page");
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(safeHref("file:///etc/passwd"), null);
  assert.equal(safeHref("/relative/path"), null);
});

test("parseInline parses bold, italic, code, markdown links and bare URLs safely", () => {
  const tokens = parseInline(
    "查看 **重要** 的 `npm run check`、*细节*、[文档](https://en.wikipedia.org/wiki/Node.js_(runtime))、[坏链](javascript:alert(1)) 与 https://example.com/a。",
  );
  assert.deepEqual(tokens, [
    { type: "text", value: "查看 " },
    { type: "strong", children: [{ type: "text", value: "重要" }] },
    { type: "text", value: " 的 " },
    { type: "code", value: "npm run check" },
    { type: "text", value: "、" },
    { type: "em", children: [{ type: "text", value: "细节" }] },
    { type: "text", value: "、" },
    { type: "link", label: "文档", href: "https://en.wikipedia.org/wiki/Node.js_(runtime)" },
    { type: "text", value: "、" },
    { type: "text", value: "坏链" },
    { type: "text", value: " 与 " },
    { type: "link", label: "https://example.com/a", href: "https://example.com/a" },
    { type: "text", value: "。" },
  ]);
});

test("parseMarkdown handles headings, lists, blockquotes, code blocks and tables", () => {
  const sample = [
    "# 总结报告",
    "",
    "第一行说明",
    "第二行延续",
    "",
    "- 条目一",
    "- 条目二",
    "",
    "1. 步骤 A",
    "2. 步骤 B",
    "",
    "> 引用内容",
    "",
    "```ts",
    "const x = 1;",
    "```",
    "",
    "| 名称 | 结果 |",
    "| --- | --- |",
    "| 项1 | 通过 |",
  ].join("\n");

  const blocks = parseMarkdown(sample);
  assert.equal(blocks.length, 7);
  assert.equal(blocks[0]?.type, "heading");
  assert.equal(blocks[1]?.type, "paragraph");
  assert.equal(blocks[2]?.type, "list");
  assert.equal(blocks[2]?.type === "list" && blocks[2].ordered, false);
  assert.equal(blocks[3]?.type, "list");
  assert.equal(blocks[3]?.type === "list" && blocks[3].ordered, true);
  assert.equal(blocks[4]?.type, "blockquote");
  assert.equal(blocks[5]?.type, "code");
  assert.equal(blocks[5]?.type === "code" && blocks[5].language, "ts");
  assert.equal(blocks[6]?.type, "table");
  assert.equal(blocks[6]?.type === "table" && blocks[6].rows.length, 1);
});

test("parseInline handles long unclosed streaming markdown links in linear time without backtracking", () => {
  const unclosed =
    "最低报价线索：[拼多多商品链接](https://mobile.yangkeduo.com/goods.html?goods_id=1033846675635&utm_source=long_streaming_preview_without_closing_paren_" +
    "a".repeat(200);
  const start = performance.now();
  const tokens = parseInline(unclosed);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 50, `parseInline took ${elapsedMs}ms on unclosed streaming link`);
  assert.ok(tokens.length > 0);
});
