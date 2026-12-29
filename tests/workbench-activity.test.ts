import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildRunActivity,
  describeWorkspaceFileEvent,
  visitedHosts,
} from "../apps/web/src/workbench/activity-model.ts";
import {
  classifyStageNarrations,
  type InterleavedBlock,
  interleaveRunBlocks,
  isRunActiveStatus,
  partitionRunActionsBySegment,
  replyTimeline,
  segmentReplyTurns,
  shouldCollapseRunProcess,
  stripMilestonePrefix,
  summarizeLiveToolState,
  upsertVerifiedLogin,
  type VerifiedLoginRecord,
} from "../apps/web/src/workbench/streaming-model.ts";
import type { Action, ConversationView } from "../packages/contracts/src/workbench/index.ts";
import type { PreviewMessage } from "../packages/contracts/src/workbench/preview.ts";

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
  assert.equal(steps[0]?.tool, "navigate");
  assert.equal(steps[0]?.status, "done");
  assert.equal(steps[1]?.label, "阅读 Best Photography websites");
  assert.equal(steps[1]?.tool, "read_page");
  assert.equal(steps[1]?.chunks, 2);
  assert.match(steps[1]?.receipt ?? "", /3,000/);
  assert.equal(steps[2]?.label, "点击「Next page」");
  assert.equal(steps[2]?.tool, "click");
  assert.equal(steps[2]?.status, "running");
  assert.deepEqual(visitedHosts(steps), ["awwwards.com", "dribbble.com"]);

  const fillSteps = buildRunActivity(
    [
      makeAction({
        id: "f1",
        request: {
          type: "fill",
          target: { observationId: "o", documentId: "d", frameId: "f", elementId: "e" },
          text: "SUPER_SECRET_VALUE",
        },
        binding: {
          url: "https://example.com/form",
          profileId: "p1",
          documentId: "d",
          fingerprint: "fp",
          label: "手机号",
          preview: "",
        },
        permission: { level: "L1", decision: "allow", reason: "ordinary field" },
        result: "SUPER_SECRET_VALUE",
      }),
    ],
    "r1",
  );
  assert.equal(fillSteps[0]?.tool, "fill");
  assert.equal(fillSteps[0]?.permissionLevel, "L1");
  assert.doesNotMatch(JSON.stringify(fillSteps[0]), /SUPER_SECRET_VALUE/);

  const failedUiSteps = buildRunActivity(
    [
      makeAction({
        id: "sc1",
        outcome: "failed_with_effect",
        request: {
          type: "set_checked",
          target: { observationId: "o", documentId: "d", frameId: "f", elementId: "e" },
          checked: true,
        },
        permission: { level: "L1", decision: "allow", reason: "ordinary control" },
        result: JSON.stringify({
          kind: "action_failed",
          recoverable: true,
          action: "set_checked",
          reason: "browser_operation_failed",
        }),
      }),
    ],
    "r1",
  );
  assert.equal(failedUiSteps[0]?.status, "failed");
  assert.equal(failedUiSteps[0]?.receipt, "控件交互失败（browser_operation_failed）");

  const tabSteps = buildRunActivity(
    [
      makeAction({
        id: "t1",
        request: { type: "open_tab", url: "https://mobile.yangkeduo.com/" },
        permission: { level: "L0", decision: "allow", reason: "browse" },
        result: JSON.stringify({
          kind: "tab_state",
          action: "open_tab",
          reused: false,
          tabs: [{ id: "1" }, { id: "2" }],
        }),
      }),
      makeAction({
        id: "t2",
        request: { type: "switch_tab", tabId: "tab-1" },
        permission: { level: "L0", decision: "allow", reason: "browse" },
        result: JSON.stringify({
          kind: "tab_state",
          action: "switch_tab",
          tabs: [{ id: "1" }, { id: "2" }],
        }),
      }),
      makeAction({
        id: "t3",
        outcome: "failed_with_effect",
        request: { type: "open_tab", url: "https://example.com/6" },
        permission: { level: "L0", decision: "allow", reason: "browse" },
        result: JSON.stringify({
          kind: "tab_error",
          action: "open_tab",
          reason: "tab_limit_reached",
        }),
      }),
    ],
    "r1",
  );
  assert.equal(tabSteps[0]?.label, "新标签打开 mobile.yangkeduo.com");
  assert.equal(tabSteps[0]?.receipt, "已在新标签页打开（当前 2 个标签）");
  assert.equal(tabSteps[1]?.label, "切换标签页");
  assert.equal(tabSteps[1]?.receipt, "已切换活动标签页（当前 2 个标签）");
  assert.equal(tabSteps[2]?.status, "failed");
  assert.equal(tabSteps[2]?.receipt, "标签数量已达上限（最多 5 个）");
});

function formatInterleavedBlock(block: InterleavedBlock<{ key: string; label: string }>): string {
  if (block.kind === "narration") return `N:${block.text}`;
  if (block.kind === "login") return `L:${block.record.host}:${block.record.mode}`;
  return `T:${block.index}:${block.step.key}`;
}

test("interleaveRunBlocks interleaves model narrations and tool steps chronologically", () => {
  const steps = [
    { key: "t1", label: "搜索" },
    { key: "t2", label: "阅读" },
  ];
  const blocks = interleaveRunBlocks(
    [
      { key: "n1", text: "我先搜索一下", streaming: false, afterStepCount: 0 },
      { key: "n2", text: "找到官方页面，开始阅读", streaming: false, afterStepCount: 1 },
      { key: "n3", text: "正在整理结论", streaming: true, afterStepCount: 2 },
    ],
    steps,
  );
  assert.deepEqual(blocks.map(formatInterleavedBlock), [
    "N:我先搜索一下",
    "T:1:t1",
    "N:找到官方页面，开始阅读",
    "T:2:t2",
    "N:正在整理结论",
  ]);
});

test("interleaveRunBlocks spreads bunched narrations from polling lag or replay and preserves gaps", () => {
  const steps = [
    { key: "t1", label: "打开网页" },
    { key: "t2", label: "搜索商品" },
    { key: "t3", label: "读取详情" },
  ];

  // Polling lag: two narrations observed before first tool poll completes.
  const lagBlocks = interleaveRunBlocks(
    [
      { key: "n1", text: "第一步打开站点", streaming: false, afterStepCount: 0 },
      { key: "n2", text: "第二步执行搜索", streaming: false, afterStepCount: 0 },
      { key: "n3", text: "第三步查看详情", streaming: true, afterStepCount: 2 },
    ],
    steps,
  );
  assert.deepEqual(lagBlocks.map(formatInterleavedBlock), [
    "N:第一步打开站点",
    "T:1:t1",
    "N:第二步执行搜索",
    "T:2:t2",
    "N:第三步查看详情",
    "T:3:t3",
  ]);

  // Reconnect replay where all narrations got stamped at steps.length: do not bunch at end.
  const endBunched = interleaveRunBlocks(
    [
      { key: "n1", text: "回合1", streaming: false, afterStepCount: 3 },
      { key: "n2", text: "回合2", streaming: false, afterStepCount: 3 },
      { key: "n3", text: "回合3", streaming: false, afterStepCount: 3 },
    ],
    steps,
  );
  assert.deepEqual(endBunched.map(formatInterleavedBlock), [
    "N:回合1",
    "T:1:t1",
    "N:回合2",
    "T:2:t2",
    "N:回合3",
    "T:3:t3",
  ]);

  // Genuine gap where tool 2 had no preceding narration.
  const gapBlocks = interleaveRunBlocks(
    [
      { key: "n1", text: "开始", streaming: false, afterStepCount: 0 },
      { key: "n2", text: "前两步完成，准备第三步", streaming: false, afterStepCount: 2 },
    ],
    steps,
  );
  assert.deepEqual(gapBlocks.map(formatInterleavedBlock), [
    "N:开始",
    "T:1:t1",
    "T:2:t2",
    "N:前两步完成，准备第三步",
    "T:3:t3",
  ]);
});

test("interleaveRunBlocks places verified login cards chronologically and folds only on completion", () => {
  const steps = [
    { key: "t1", label: "打开京东" },
    { key: "t2", label: "搜索商品" },
  ];
  const loginRecord: VerifiedLoginRecord = {
    id: "r1:2:jd.com",
    runId: "r1",
    host: "jd.com",
    title: "京东首页",
    mode: "qr",
    verifiedAt: 1_700_000_000_000,
    afterStepCount: 1,
  };
  const updatedLogin = upsertVerifiedLogin([loginRecord], {
    ...loginRecord,
    mode: "password",
    verifiedAt: 1_700_000_005_000,
  });
  assert.equal(updatedLogin.length, 1);
  assert.equal(updatedLogin[0]?.mode, "password");

  const blocks = interleaveRunBlocks(
    [
      { key: "n1", text: "我先打开京东页面", streaming: false, afterStepCount: 0 },
      { key: "n2", text: "登录已验证通过，继续搜索商品", streaming: false, afterStepCount: 1 },
    ],
    steps,
    updatedLogin,
  );
  assert.deepEqual(
    blocks.map((b) =>
      b.kind === "narration"
        ? `N:${b.text}`
        : b.kind === "login"
          ? `L:${b.record.host}:${b.record.mode}`
          : `T:${b.index}:${b.step.key}`,
    ),
    ["N:我先打开京东页面", "T:1:t1", "L:jd.com:password", "N:登录已验证通过，继续搜索商品", "T:2:t2"],
  );

  // Active states (running/suspended/queued/interrupting) keep process + verified login expanded.
  assert.equal(isRunActiveStatus("running"), true);
  assert.equal(isRunActiveStatus("suspended"), true);
  assert.equal(isRunActiveStatus("queued"), true);
  assert.equal(isRunActiveStatus("interrupting"), true);
  assert.equal(isRunActiveStatus("completed"), false);
  assert.equal(isRunActiveStatus("failed"), false);
  assert.equal(isRunActiveStatus("stopped"), false);

  assert.equal(
    shouldCollapseRunProcess({ isActive: true, hasProcessBlocks: true, hasFinalReply: true }),
    false,
  );
  assert.equal(
    shouldCollapseRunProcess({ isActive: false, hasProcessBlocks: true, hasFinalReply: true }),
    true,
  );
  assert.equal(
    shouldCollapseRunProcess({ isActive: false, hasProcessBlocks: true, hasFinalReply: false }),
    false,
  );
  assert.equal(
    shouldCollapseRunProcess({ isActive: false, hasProcessBlocks: false, hasFinalReply: true }),
    false,
  );
});

test("activity-model formats upload_file and workspace file events safely", () => {
  const uploadSteps = buildRunActivity(
    [
      makeAction({
        id: "u1",
        request: {
          type: "upload_file",
          target: { observationId: "o", documentId: "d", frameId: "f", elementId: "e" },
          fileId: "resume-2026-pdf",
        },
        binding: {
          url: "https://jobs.example.com/apply",
          profileId: "p1",
          documentId: "d",
          fingerprint: "fp",
          label: "个人简历",
          preview: "",
        },
        permission: { level: "L2", decision: "confirm", reason: "file upload" },
        result: JSON.stringify({
          kind: "file_control",
          selectedCount: 1,
          fileName: "alice-resume.pdf",
        }),
      }),
    ],
    "r1",
  );
  assert.equal(uploadSteps[0]?.label, "上传附件「个人简历」");
  assert.match(uploadSteps[0]?.args ?? "", /resume-2026-pdf/);
  assert.match(uploadSteps[0]?.receipt ?? "", /alice-resume\.pdf/);

  const verifiedUploadSteps = buildRunActivity(
    [
      makeAction({
        id: "u2",
        request: {
          type: "upload_file",
          target: { observationId: "o", documentId: "d", frameId: "f", elementId: "e" },
          fileId: "att-1",
        },
        permission: { level: "L2", decision: "confirm", reason: "file upload" },
        result: JSON.stringify({
          kind: "attachment_verification",
          id: "att-1",
          fileName: "alice-resume.pdf",
          accepted: true,
        }),
      }),
    ],
    "r1",
  );
  assert.equal(verifiedUploadSteps[0]?.receipt, "已上传并核验附件：alice-resume.pdf");

  const writeStep = describeWorkspaceFileEvent({
    id: "ws-1",
    tool: "write_workspace_file",
    path: "artifacts/price-comparison.md",
    size: 2048,
    status: "done",
  });
  assert.equal(writeStep.tool, "write_workspace_file");
  assert.equal(writeStep.permissionLevel, "L1");
  assert.equal(writeStep.label, "写入工作区文件「artifacts/price-comparison.md」");
  assert.equal(writeStep.receipt, "已保存到工作区 artifacts/price-comparison.md（2.0 KB）");

  const listStep = describeWorkspaceFileEvent({
    id: "ws-2",
    tool: "list_workspace_files",
    subdir: "uploads",
    count: 3,
    status: "done",
  });
  assert.equal(listStep.permissionLevel, "L0");
  assert.equal(listStep.receipt, "工作区共 3 个文件");

  const readFailStep = describeWorkspaceFileEvent({
    id: "ws-3",
    tool: "read_workspace_file",
    path: "uploads/resume.pdf",
    status: "failed",
    error: "workspace_path_forbidden",
  });
  assert.equal(readFailStep.status, "failed");
  assert.match(readFailStep.receipt ?? "", /workspace_path_forbidden/);
});

test("segmentReplyTurns and partitionRunActionsBySegment isolate each user clarification reply into its own Agent turn block", () => {
  const segments = segmentReplyTurns([
    {
      key: "m3",
      runId: "r-resume",
      role: "user",
      text: "帮我去字节投递一下简历",
      label: "你",
      temporary: false,
      kind: "persisted",
      sequence: 3,
    },
    {
      key: "m5",
      runId: "r-resume",
      role: "assistant",
      text: "你是哪一届毕业的？",
      label: "Agent",
      temporary: false,
      kind: "persisted",
      sequence: 5,
    },
    {
      key: "m6",
      runId: "r-resume",
      role: "user",
      text: "2027毕业",
      label: "你",
      temporary: false,
      kind: "persisted",
      sequence: 6,
    },
    {
      key: "m8",
      runId: "r-resume",
      role: "assistant",
      text: "意向城市选哪几个？",
      label: "Agent",
      temporary: false,
      kind: "persisted",
      sequence: 8,
    },
    {
      key: "m9",
      runId: "r-resume",
      role: "user",
      text: "上海、杭州、深圳",
      label: "你",
      temporary: false,
      kind: "persisted",
      sequence: 9,
    },
    {
      key: "preview-live",
      runId: "r-resume",
      role: "assistant",
      text: "正在填写意向城市…",
      label: "Agent · 执行过程",
      temporary: true,
      kind: "text",
    },
  ]);

  assert.equal(segments.length, 3);
  assert.equal(segments[0]?.userBubble?.text, "帮我去字节投递一下简历");
  assert.deepEqual(
    segments[0]?.assistantBubbles.map((b) => b.text),
    ["你是哪一届毕业的？"],
  );
  assert.equal(segments[0]?.isLatestForRun, false);

  assert.equal(segments[1]?.userBubble?.text, "2027毕业");
  assert.deepEqual(
    segments[1]?.assistantBubbles.map((b) => b.text),
    ["意向城市选哪几个？"],
  );
  assert.equal(segments[1]?.isLatestForRun, false);

  assert.equal(segments[2]?.userBubble?.text, "上海、杭州、深圳");
  assert.deepEqual(
    segments[2]?.assistantBubbles.map((b) => b.text),
    ["正在填写意向城市…"],
  );
  assert.equal(segments[2]?.isLatestForRun, true);

  const actions: Action[] = [
    makeAction({
      id: "a1",
      runId: "r-resume",
      instructionSequence: 3,
      request: { type: "navigate", url: "https://jobs.bytedance.com/campus" },
    }),
    makeAction({
      id: "a2",
      runId: "r-resume",
      instructionSequence: 6,
      request: { type: "navigate", url: "https://jobs.bytedance.com/campus/position/1/detail" },
    }),
    makeAction({
      id: "a3",
      runId: "r-resume",
      instructionSequence: 9,
      request: { type: "scroll", direction: "down" },
    }),
  ];
  const partitioned = partitionRunActionsBySegment(
    actions,
    "r-resume",
    segments.map((s) => s.userSequence),
  );
  assert.deepEqual(
    partitioned.get(0)?.map((a) => a.id),
    ["a1"],
  );
  assert.deepEqual(
    partitioned.get(1)?.map((a) => a.id),
    ["a2"],
  );
  assert.deepEqual(
    partitioned.get(2)?.map((a) => a.id),
    ["a3"],
  );
});

test("summarizeLiveToolState consolidates multi-step tool calls into one dynamic animated status line", () => {
  const boot = summarizeLiveToolState({ steps: [], runStatus: "running" });
  assert.equal(boot.tone, "thinking");
  assert.equal(boot.animated, true);
  assert.match(boot.headline, /观察网页/);

  const calling = summarizeLiveToolState({
    steps: [
      { key: "s1", tool: "navigate", label: "搜索「iPhone 16」", chunks: 1, status: "done" },
      { key: "s2", tool: "read_page", label: "阅读 Apple 官网", chunks: 2, status: "running" },
    ],
    runStatus: "running",
  });
  assert.equal(calling.tone, "calling");
  assert.equal(calling.animated, true);
  assert.equal(calling.headline, "正在阅读 Apple 官网（2 段）");
  assert.equal(calling.toolName, "read_page");
  assert.equal(calling.counter, "第 2 步");

  const betweenTurns = summarizeLiveToolState({
    steps: [
      { key: "s1", tool: "navigate", label: "搜索「iPhone 16」", chunks: 1, status: "done" },
      { key: "s2", tool: "read_page", label: "阅读 Apple 官网", chunks: 2, status: "done" },
    ],
    runStatus: "running",
  });
  assert.equal(betweenTurns.tone, "thinking");
  assert.equal(betweenTurns.animated, true);
  assert.equal(betweenTurns.headline, "已完成阅读 Apple 官网（2 段），正在分析下一步…");
  assert.equal(betweenTurns.counter, "2 步");

  const streamingRoutine = summarizeLiveToolState({
    steps: [{ key: "s1", tool: "navigate", label: "搜索「百炼」", chunks: 1, status: "done" }],
    runStatus: "running",
    liveNote: {
      key: "r1/1/m2/0",
      text: "首轮结果多是第三方横评，先查阿里云百炼官方文档。",
      streaming: true,
    },
  });
  assert.equal(streamingRoutine.tone, "thinking");
  assert.equal(streamingRoutine.animated, true);
  assert.equal(streamingRoutine.headline, "首轮结果多是第三方横评，先查阿里云百炼官方文档。");
  assert.equal(streamingRoutine.counter, "1 步");

  const staleRoutine = summarizeLiveToolState({
    steps: [{ key: "s1", tool: "navigate", label: "搜索「百炼」", chunks: 1, status: "done" }],
    runStatus: "running",
    liveNote: {
      key: "r1/1/m1/0",
      text: "首轮结果多是第三方横评，先查阿里云百炼官方文档。",
      streaming: false,
    },
  });
  assert.equal(staleRoutine.headline, "已完成搜索「百炼」，正在分析下一步…");

  const generatingFinal = summarizeLiveToolState({
    steps: [{ key: "s1", tool: "navigate", label: "打开页面", chunks: 1, status: "done" }],
    runStatus: "running",
    generatingFinal: true,
  });
  assert.equal(generatingFinal.tone, "thinking");
  assert.equal(generatingFinal.animated, true);
  assert.match(generatingFinal.headline, /输出最终结果/);

  const approval = summarizeLiveToolState({
    steps: [{ key: "s1", tool: "click", label: "点击「提交」", chunks: 1, status: "approval" }],
    runStatus: "suspended",
    runReason: "approval",
  });
  assert.equal(approval.tone, "approval");
  assert.equal(approval.animated, false);
  assert.equal(approval.headline, "等待确认：点击「提交」");

  const recovering = summarizeLiveToolState({
    steps: [{ key: "s1", tool: "navigate", label: "打开页面", chunks: 1, status: "done" }],
    runStatus: "running",
    recovering: true,
    recoveryAttempt: 2,
  });
  assert.equal(recovering.tone, "recovering");
  assert.equal(recovering.animated, true);
  assert.match(recovering.headline, /2\/2/);
});

test("classifyStageNarrations keeps only major milestones in stage list and routes routine chatter to single-line ticker", () => {
  const view: Pick<ConversationView, "messages" | "runs"> = {
    messages: [
      {
        id: "u1",
        workspaceId: "w",
        conversationId: "c",
        runId: "r1",
        sequence: 1,
        role: "user",
        text: "调研大厂 Agent 产品",
      },
    ],
    runs: [
      {
        id: "r1",
        workspaceId: "w",
        conversationId: "c",
        sessionId: "s",
        goal: "调研大厂 Agent 产品",
        status: "running",
        epoch: 1,
        summary: "",
        reason: null,
        error: null,
        steps: 6,
        control: null,
        restoreCheckpoint: false,
      },
    ],
  };
  const previews: PreviewMessage[] = [
    {
      runId: "r1",
      epoch: 1,
      messageId: "m1/0",
      sequence: 1,
      kind: "text",
      state: "ended",
      text: "首轮结果多是第三方横评，先查阿里云百炼官方文档。",
    },
    {
      runId: "r1",
      epoch: 1,
      messageId: "m2/0",
      sequence: 2,
      kind: "text",
      state: "ended",
      text: "百炼总览页主要介绍模型服务，继续查应用构建文档。",
    },
    {
      runId: "r1",
      epoch: 1,
      messageId: "m3/0",
      sequence: 3,
      kind: "text",
      state: "ended",
      text: "[阶段结果] 阿里云百炼：提供流程编排、托管运行与企业治理能力。",
    },
    {
      runId: "r1",
      epoch: 1,
      messageId: "m4/0",
      sequence: 4,
      kind: "text",
      state: "ended",
      text: "页面在翻页时发生变化，重新读取腾讯云文档。",
    },
    {
      runId: "r1",
      epoch: 1,
      messageId: "m5/0",
      sequence: 5,
      kind: "text",
      state: "streaming",
      text: "[阶段",
    },
  ];
  const bubbles = replyTimeline(view, previews, false);
  assert.equal(bubbles[0]?.label, "");
  for (const bubble of bubbles) {
    assert.doesNotMatch(bubble.label, /Agent|你/);
  }
  const classified = classifyStageNarrations(
    bubbles.filter((b) => b.role === "assistant" && b.kind === "text"),
    true,
  );
  // Routine step chatter and partial streaming tag never pile up in milestones.
  assert.deepEqual(classified.milestones, [
    {
      key: "r1/1/m3/0",
      round: 1,
      text: "阿里云百炼：提供流程编排、托管运行与企业治理能力。",
      streaming: false,
    },
  ]);
  assert.deepEqual(classified.latestRoutineNote, {
    key: "r1/1/m4/0",
    text: "页面在翻页时发生变化，重新读取腾讯云文档。",
    streaming: false,
  });
  assert.equal(
    stripMilestonePrefix("[Stage] Tencent ADP supports 3 deployment modes."),
    "Tencent ADP supports 3 deployment modes.",
  );

  // Once the streaming milestone tag completes and body arrives, it streams in milestones.
  const withStreamingMilestone = classifyStageNarrations(
    [
      ...bubbles.filter((b) => b.role === "assistant" && b.kind === "text").slice(0, 4),
      {
        key: "r1/1/m5/0",
        text: "[阶段结果] 腾讯云 ADP：支持公有云与私有化部署…",
        streamState: "streaming",
        temporary: true,
      },
    ],
    true,
  );
  assert.equal(withStreamingMilestone.milestones.length, 2);
  assert.deepEqual(withStreamingMilestone.milestones[1], {
    key: "r1/1/m5/0",
    round: 2,
    text: "腾讯云 ADP：支持公有云与私有化部署…",
    streaming: true,
  });

  const run = view.runs[0];
  assert.ok(run);
  run.status = "completed";
  run.summary = "最终调研对比结论";
  view.messages.push({
    id: "a1",
    workspaceId: "w",
    conversationId: "c",
    runId: "r1",
    sequence: 2,
    role: "assistant",
    text: "最终调研对比结论",
  });
  const completedBubbles = replyTimeline(view, previews, false);
  for (const bubble of completedBubbles) {
    assert.doesNotMatch(bubble.label, /Agent|你/);
  }
});
