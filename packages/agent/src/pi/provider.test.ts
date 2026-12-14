import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import type { PageState } from "@pba/contracts/workbench";
import type { StreamDiagnostic } from "./diagnostics.ts";
import {
  modelFailureFromCode,
  modelFailureNotice,
  providerFailure,
  retryAfter,
  retryableModelFailure,
  streamFailure,
} from "./model-errors.ts";
import { createWorkbenchModel } from "./provider.ts";
import { runWorkbenchPi } from "./workbench.ts";
import { meteredStream } from "./workbench-meter.ts";

test("real transport uses Pi native tools, records usage and resumes from tool results (local SSE)", async () => {
  const requests: {
    tools: { function: { name: string } }[];
    response_format?: unknown;
    messages: { role: string }[];
    stream: boolean;
  }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    requests.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const tool = requests.length === 1;
    const delta = {
      tool_calls: [
        {
          index: 0,
          id: tool ? "call-r6" : "call-finish",
          type: "function",
          function: tool
            ? {
                name: "browser_action",
                arguments: JSON.stringify({ action: { type: "navigate", url: "https://example.com/" } }),
              }
            : {
                name: "finish_task",
                arguments: JSON.stringify({ summary: "已打开 Example Domain。" }),
              },
        },
      ],
    };
    res.write(
      `data: ${JSON.stringify({ id: "local", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({ id: "local", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const env = {
    PBA_MODEL_MODE: "pi",
    PBA_ALLOW_MODEL_CALLS: "true",
    PBA_MODEL_PROVIDER: "openai-compatible",
    PBA_MODEL_API_KEY: "local-fixture",
    PBA_MODEL_ID: "local-tools",
    PBA_MODEL_BASE_URL: `http://127.0.0.1:${addr.port}/v1`,
  };
  let actions = 0,
    receipts = 0;
  try {
    const model = createWorkbenchModel(env);
    const answer = await runWorkbenchPi(
      model,
      {
        calls: {
          async reserve() {
            return "local";
          },
          async dispatch() {},
          async settle(_id, usage) {
            assert.equal(usage?.input, 100);
            receipts++;
          },
          async cancel() {},
        },
        async observe() {
          return {
            id: "local",
            url: "https://example.com/",
            title: "Example Domain",
            text: "Example Domain",
            elements: [],
          } satisfies PageState;
        },
        async act(_id, action) {
          assert.equal(receipts, 1);
          assert.equal(action.type, "navigate");
          actions++;
          return { actionId: "local", state: "done", result: "Example Domain", isError: false };
        },
        async checkpoint() {},
        async requestInput() {
          assert.fail("unexpected input request");
        },
        async handoff() {
          assert.fail("unexpected handoff");
        },
        async plan() {
          throw new Error("unused");
        },
      },
      "打开 Example Domain",
      [],
      new AbortController().signal,
      { instructions: [], actions: [] },
    );
    assert.match(answer, /Example Domain/);
    assert.equal(actions, 1);
    assert.equal(receipts, 2);
    assert.equal(requests.length, 2);
    assert.ok(requests[0]?.tools.some((t) => t.function.name === "browser_action"));
    assert.equal(requests[0]?.response_format, undefined);
    assert.ok(requests[1]?.messages.some((m) => m.role === "tool"));
    assert.equal(requests[0]?.stream, true);
    assert.throws(() => createWorkbenchModel({ ...env, PBA_ALLOW_MODEL_CALLS: "false" }));
    assert.equal(requests.length, 2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("provider failures use structured evidence, never infer status or quota from secret prose", () => {
  for (const [status, expected] of [
    [400, "invalid_request"],
    [401, "authentication"],
    [403, "permission"],
    [404, "endpoint_or_model"],
    [408, "timeout"],
    [413, "request_too_large"],
    [422, "invalid_request"],
    [429, "rate_or_quota"],
    [500, "unavailable"],
    [503, "unavailable"],
    [504, "timeout"],
    [302, "http_error"],
    [200, "unknown"],
  ] as const) {
    const failure = providerFailure({ responseStatus: status, cause: new Error("SECRET 401 quota") });
    assert.equal(failure.providerCategory, expected);
    assert.equal(failure.responseStatus, status);
    assert.doesNotMatch(JSON.stringify(failure) + modelFailureNotice(failure), /SECRET/);
  }
  const secret = new Error("401 SECRET insufficient quota https://secret.invalid");
  assert.equal(providerFailure({ cause: secret }).providerCategory, "unknown");
  assert.equal(providerFailure({ responseStatus: Number.NaN }).responseStatus, undefined);
  assert.equal(providerFailure({ responseStatus: 700 }).responseStatus, undefined);
  const failure = providerFailure({
    cause: new Error("SECRET", { cause: Object.assign(secret, { code: "ECONNRESET" }) }),
  });
  assert.equal(failure.networkCode, "ECONNRESET");
  assert.equal(failure.providerCategory, "network");
  assert.equal(
    providerFailure({ cause: Object.assign(new Error("SECRET"), { code: "SECRET" }) }).networkCode,
    undefined,
  );
  assert.equal(providerFailure({ cancelled: true, responseStatus: 401 }).code, "model_cancelled");
  for (const unsafe of [
    "model_stream_SECRET",
    "model_stream_provider_error:authentication:SECRET",
    "model_timeout:SECRET",
  ])
    assert.equal(modelFailureFromCode(unsafe), undefined);
  assert.match(modelFailureNotice(providerFailure({ responseStatus: 429 })), /无法区分/);
});

test("HTTP 200 failures retain safe stream evidence and discard partial tools", async () => {
  const model = createWorkbenchModel({
    PBA_MODEL_MODE: "pi",
    PBA_ALLOW_MODEL_CALLS: "true",
    PBA_MODEL_PROVIDER: "openai-compatible",
    PBA_MODEL_API_KEY: "local-fixture",
    PBA_MODEL_ID: "local-errors",
    PBA_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
  });
  for (const [finish, reason, retryable] of [
    [null, "missing_finish_reason", true],
    ["network_error", "network_error", true],
    ["content_filter", "content_filter", false],
    ["SECRET", "sdk_error", true],
  ] as const) {
    const partial = {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "partial",
                type: "function",
                function: { name: "browser_action", arguments: '{"action":' },
              },
            ],
          },
          finish_reason: finish,
        },
      ],
    };
    const stream = await model.stream(model.model, normalizeContext({ messages: [] }), {
      fetch: async () =>
        new Response(`data: ${JSON.stringify(partial)}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const message = await stream.result();
    const detail = streamFailure(message);
    assert.equal(detail.streamReason, reason);
    assert.equal(detail.responseStatus, 200);
    assert.equal(retryableModelFailure(detail), retryable);
    assert.deepEqual(message.content, []);
    assert.doesNotMatch(JSON.stringify({ message, detail }), /SECRET|partial/);
  }
  for (const code of [401, 403, 400, 404, 413])
    assert.equal(retryableModelFailure(providerFailure({ responseStatus: code })), false);
  for (const code of [429, 502, 503, 504])
    assert.equal(retryableModelFailure(providerFailure({ responseStatus: code })), true);
  assert.equal(retryAfter("8"), 8000);
  assert.equal(retryAfter("Thu, 01 Jan 1970 00:00:10 GMT", 1000), 9000);
  assert.equal(retryAfter("SECRET"), undefined);
  const disconnected = await model.stream(model.model, normalizeContext({ messages: [] }), {
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(
              new Error("SECRET socket detail", {
                cause: Object.assign(new Error("SECRET address"), { code: "ECONNRESET" }),
              }),
            );
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  });
  const network = streamFailure(await disconnected.result());
  assert.equal(network.networkCode, "ECONNRESET");
  assert.equal(network.responseStatus, 200);
  assert.equal(network.failureStage, "response_stream");
  assert.equal(retryableModelFailure(network), true);
  assert.doesNotMatch(JSON.stringify(network), /SECRET/);
  const limited = await model.stream(model.model, normalizeContext({ messages: [] }), {
    fetch: async () =>
      new Response(JSON.stringify({ error: { message: "SECRET" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "12" },
      }),
  });
  assert.equal(streamFailure(await limited.result()).retryAfterMs, 12000);
});

test("local HTTP failures retain safe status through SDK, meter and handoff without retry or tool execution", async () => {
  let status = 401;
  let requests = 0;
  const secret = "SECRET-provider-body-and-key";
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {
      /* drain request without retaining it */
    }
    requests++;
    if (status === 200) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ id: "local", choices: [{ index: 0, delta: {}, finish_reason: "error" }] })}\n\ndata: [DONE]\n\n`,
      );
    } else {
      res.writeHead(status, { "content-type": "application/json", "x-secret": secret });
      res.end(JSON.stringify({ error: { message: secret, code: secret, type: secret } }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const model = createWorkbenchModel({
    PBA_MODEL_MODE: "pi",
    PBA_ALLOW_MODEL_CALLS: "true",
    PBA_MODEL_PROVIDER: "openai-compatible",
    PBA_MODEL_API_KEY: secret,
    PBA_MODEL_ID: "local-errors",
    PBA_MODEL_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
  });
  const diagnostics: StreamDiagnostic[] = [];
  let settled = 0;
  const calls = {
    async reserve() {
      return "call";
    },
    async dispatch() {},
    async cancel() {
      assert.fail("a dispatched error is not a cancelled reservation");
    },
    async settle(_id: string, usage: unknown, reason: string | null) {
      assert.equal(usage, null);
      assert.equal(reason, "provider_interrupted");
      settled++;
    },
    diagnostic(_id: string, event: StreamDiagnostic) {
      diagnostics.push(event);
      throw new Error(secret);
    },
  };
  try {
    for (const [http, category] of [
      [400, "invalid_request"],
      [401, "authentication"],
      [403, "permission"],
      [404, "endpoint_or_model"],
      [429, "rate_or_quota"],
      [503, "unavailable"],
      [200, "unknown"],
    ] as const) {
      status = http;
      diagnostics.length = 0;
      const before = requests;
      const output = await meteredStream(model.stream, calls)(
        model.model,
        normalizeContext({ messages: [] }),
      );
      const message = await output.result();
      assert.equal(requests, before + 1, "no SDK or application retry");
      assert.equal(message.errorMessage, `model_stream_provider_error:${category}`);
      assert.deepEqual(message.content, []);
      assert.equal(message.usage.totalTokens, 0);
      const failure = diagnostics.filter((d) => d.phase === "failed");
      assert.equal(failure.length, 1);
      assert.equal(failure[0]?.responseStatus, http);
      assert.equal(failure[0]?.providerCategory, category);
      assert.doesNotMatch(JSON.stringify({ diagnostics, message }), /SECRET|x-secret/);
    }
    assert.equal(settled, 7);
    status = 401;
    let handoffs = 0;
    const before = requests;
    await assert.rejects(
      runWorkbenchPi(
        model,
        {
          calls,
          async observe() {
            return { id: "local", url: "about:blank", title: "local", text: "", elements: [] };
          },
          async act() {
            assert.fail("no tools after provider failure");
          },
          async checkpoint() {},
          async requestInput() {
            assert.fail("not missing user input");
          },
          async plan() {
            assert.fail("no plan");
          },
          async handoff(notice) {
            handoffs++;
            assert.match(notice, /鉴权失败/);
            assert.match(notice, /不会自动重发/);
            assert.doesNotMatch(notice, /SECRET/);
          },
        },
        "你好",
        [],
        new AbortController().signal,
        { instructions: [], actions: [] },
      ),
      /model_stream_provider_error:authentication/,
    );
    assert.equal(handoffs, 1);
    assert.equal(requests, before + 1);

    // No external connection: injected transport exposes a structured network cause.
    const output = await model.stream(model.model, normalizeContext({ messages: [] }), {
      fetch: async () => {
        throw new Error(secret, { cause: Object.assign(new Error(secret), { code: "ECONNRESET" }) });
      },
    });
    const message = await output.result();
    assert.equal(streamFailure(message).networkCode, "ECONNRESET");
    assert.equal(message.errorMessage, "model_stream_provider_error:network");
    assert.doesNotMatch(JSON.stringify(message), /SECRET/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("createWorkbenchModel preserves caller cacheRetention instead of clobbering it with none", async () => {
  const model = createWorkbenchModel({
    PBA_MODEL_MODE: "pi",
    PBA_ALLOW_MODEL_CALLS: "true",
    PBA_MODEL_PROVIDER: "openai-compatible",
    PBA_MODEL_API_KEY: "local-fixture",
    PBA_MODEL_ID: "local-cache",
    PBA_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
  });
  const selected = {
    ...model.model,
    compat: {
      ...(model.model.compat && typeof model.model.compat === "object" ? model.model.compat : {}),
      promptCacheKeyMode: "enabled" as const,
    },
  };
  const payloads: Record<string, unknown>[] = [];
  const fakeFetch = async (_input: unknown, init?: RequestInit) => {
    payloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return new Response(
      `data: ${JSON.stringify({ id: "local", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  const cached = await model.stream(selected, normalizeContext({ messages: [] }), {
    cacheRetention: "short",
    sessionId: "conv-cache-1",
    fetch: fakeFetch,
  });
  await cached.result();
  const uncached = await model.stream(selected, normalizeContext({ messages: [] }), {
    sessionId: "conv-cache-1",
    fetch: fakeFetch,
  });
  await uncached.result();
  assert.equal(payloads[0]?.prompt_cache_key, "conv-cache-1");
  assert.equal(payloads[1]?.prompt_cache_key, undefined);
});

test("dual-model vision escalation routes pure-DOM turns to fast-dom and image turns to pro-vision", async () => {
  const requests: { model?: string; messages?: unknown[] }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    requests.push(JSON.parse(body) as { model?: string; messages?: unknown[] });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const step = requests.length;
    const toolCall =
      step === 1
        ? {
            id: "call-wait",
            name: "browser_action",
            arguments: JSON.stringify({ action: { type: "wait" } }),
          }
        : step === 2
          ? {
              id: "call-shot",
              name: "capture_screenshot",
              arguments: JSON.stringify({ annotate: true }),
            }
          : {
              id: "call-finish",
              name: "finish_task",
              arguments: JSON.stringify({ summary: "已通过视觉升级模型确认页面图像内容。" }),
            };
    res.write(
      `data: ${JSON.stringify({
        id: `local-${step}`,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: toolCall.id,
                  type: "function",
                  function: { name: toolCall.name, arguments: toolCall.arguments },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: `local-${step}`,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 80, completion_tokens: 16, total_tokens: 96 },
      })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  try {
    const model = createWorkbenchModel({
      PBA_MODEL_MODE: "pi",
      PBA_ALLOW_MODEL_CALLS: "true",
      PBA_MODEL_PROVIDER: "openai-compatible",
      PBA_MODEL_API_KEY: "local-fixture",
      PBA_MODEL_ID: "fast-dom",
      PBA_MODEL_VISION: "false",
      PBA_VISION_MODEL_ID: "pro-vision",
      PBA_MODEL_BASE_URL: `http://127.0.0.1:${addr.port}/v1`,
    });
    assert.equal(model.model.id, "fast-dom");
    assert.equal(model.visionModel?.id, "pro-vision");

    const answer = await runWorkbenchPi(
      model,
      {
        calls: {
          reserve: async () => "call",
          dispatch: async () => {},
          settle: async () => {},
          cancel: async () => {},
        },
        observe: async () => ({
          id: "obs-1",
          url: "https://shop.example.com/promo",
          title: "Promo",
          text: "Banner only",
          elements: [],
        }),
        captureScreenshot: async () => ({
          data: "AAAA",
          mimeType: "image/jpeg",
          url: "https://shop.example.com/promo",
          title: "Promo",
          annotations: [{ index: 1, elementId: "btn-1", role: "button", name: "Buy" }],
        }),
        act: async () => ({ actionId: "act-1", state: "done", result: "waited", isError: false }),
        checkpoint: async () => {},
        requestInput: async () => assert.fail("unexpected input request"),
        handoff: async () => assert.fail("unexpected handoff"),
        plan: async () => assert.fail("unexpected chat plan"),
      },
      "检查活动页海报价格",
      [],
      new AbortController().signal,
      { instructions: [], actions: [] },
    );

    assert.equal(answer, "已通过视觉升级模型确认页面图像内容。");
    assert.deepEqual(
      requests.map((r) => r.model),
      ["fast-dom", "fast-dom", "pro-vision"],
    );
    assert.match(JSON.stringify(requests[2]?.messages ?? []), /image_url/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
