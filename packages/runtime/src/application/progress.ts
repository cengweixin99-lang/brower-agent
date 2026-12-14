import { createHash } from "node:crypto";
import type {
  Action,
  ActionBinding,
  ChatSnapshot,
  PageState,
  Progress as TaskProgress,
} from "@pba/contracts/workbench";
import { parseQuestions, RuntimeError } from "@pba/contracts/workbench";
import { verifyTurn } from "../domain/chat-verification.ts";
import { assertExecution } from "../domain/state.ts";
import type { Transaction } from "../ports/store.ts";
import type { Runtime } from "./runtime.ts";

export class Progress {
  readonly runtime: Runtime;
  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }
  async get(tx: Transaction, runId: string): Promise<TaskProgress> {
    return (
      (await tx.get("progress", runId)) ?? {
        ...this.runtime.entity(runId),
        runId,
        thread: null,
        turns: [],
        observations: 0,
        limit: 32,
        fingerprint: "",
        unchanged: 0,
        passive: 0,
        lastAction: "",
        warning: null,
      }
    );
  }
  plan(runId: string, epoch: number, questions: unknown, chat: ChatSnapshot | null) {
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      if (!chat || (chat.status && chat.status !== "ready"))
        throw new RuntimeError("chat_adapter_unavailable");
      const parsed = parseQuestions(questions),
        p = await this.get(tx, runId);
      if (p.turns.length) {
        if (JSON.stringify(p.turns.map((t) => t.question)) !== JSON.stringify(parsed))
          throw new RuntimeError("chat_plan_conflict");
        return p;
      }
      p.thread = chat.thread;
      p.turns = parsed.map((question) => ({
        id: this.runtime.newId(),
        question,
        status: "pending",
        actionId: null,
        baseline: [],
        userId: null,
        replyId: null,
        reply: "",
        candidate: "",
        candidateAt: 0,
        evidence: [],
      }));
      await tx.put("progress", p);
      return p;
    });
  }
  async dispatch(tx: Transaction, action: Action, chat?: ChatSnapshot | null) {
    const p = await this.get(tx, action.runId);
    if (action.request.type === "chat_send") {
      const request = action.request;
      const turn = p.turns.find((t) => t.id === request.turnId);
      if (
        !turn ||
        turn.question !== request.text ||
        turn.status !== "pending" ||
        turn.actionId ||
        !chat ||
        chat.thread !== p.thread ||
        chat.busy ||
        chat.draft !== request.text.trim() ||
        p.turns.some((t) => p.turns.indexOf(t) < p.turns.indexOf(turn) && t.status !== "verified")
      )
        throw new RuntimeError("chat_turn_not_dispatchable");
      turn.actionId = action.id;
      turn.baseline = chat.messages.map((m) => m.id);
      turn.status = "sending";
    }
    p.lastAction = action.request.type;
    p.passive = ["wait", "scroll"].includes(p.lastAction) ? p.passive + 1 : 0;
    await tx.put("progress", p);
  }
  private repeatKey(action: Action, binding: ActionBinding): string | null {
    const { request } = action;
    if (["chat_send", "verify_form", "form_plan", "wait", "scroll"].includes(request.type)) return null;
    const target = "target" in request ? binding.targetKey : binding.url;
    if (!target) return null; // Old bindings have no trustworthy node identity.
    const detail = "target" in request ? { ...request, target: undefined } : request;
    return createHash("sha256")
      .update(JSON.stringify([target, detail]))
      .digest("hex");
  }
  async checkRepeat(tx: Transaction, action: Action, binding: ActionBinding) {
    const p = await this.get(tx, action.runId);
    const key = this.repeatKey(action, binding);
    if (!key || !p.repetitions?.some((entry) => entry.key === key && entry.count >= 2)) return null;
    p.blockedRepeats = (p.blockedRepeats ?? 0) + 1;
    p.advice =
      "重复动作已阻止：同一目标已连续得到相同结果。请重新观察并改用其他目标或方法；不要刷新已填写草稿，不要重复提交。";
    await tx.put("progress", p);
    return { message: p.advice, pause: p.blockedRepeats >= 2 };
  }
  async settled(tx: Transaction, action: Action) {
    if (!action.binding || !["succeeded", "failed_no_effect"].includes(action.outcome ?? "")) return;
    const key = this.repeatKey(action, action.binding);
    if (!key) return;
    const p = await this.get(tx, action.runId);
    const result = createHash("sha256")
      .update(JSON.stringify([action.outcome, action.result]))
      .digest("hex");
    const prior = p.repetitions?.find((entry) => entry.key === key);
    const count = prior?.result === result ? prior.count + 1 : 1;
    p.repetitions = [
      ...(p.repetitions ?? []).filter((entry) => entry.key !== key),
      { key, result, count },
    ].slice(-12);
    p.advice =
      count >= 2
        ? "同一目标两次返回相同结果；空值也是有效读取证据。不要再重复此动作，改用其他证据或完成校验。"
        : "";
    if (count === 1) p.blockedRepeats = 0;
    await tx.put("progress", p);
  }
  observe(runId: string, epoch: number, page: PageState) {
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      const p = await this.get(tx, runId);
      p.observations++;
      const fingerprint = createHash("sha256")
        .update(JSON.stringify(page.chat ?? [page.url, page.text]))
        .digest("hex");
      p.unchanged =
        fingerprint === p.fingerprint && ["wait", "scroll"].includes(p.lastAction) ? p.unchanged + 1 : 0;
      if (page.chat?.adapter === "chatgpt" && fingerprint !== p.fingerprint) p.passive = 0;
      if (p.fingerprint && fingerprint !== p.fingerprint) {
        p.repetitions = [];
        p.blockedRepeats = 0;
        p.advice = "";
      }
      p.fingerprint = fingerprint;
      const first = p.turns[0];
      if (
        page.chat?.previousThread === p.thread &&
        first &&
        ["sending", "sent"].includes(first.status) &&
        page.chat.messages.some(
          (m) => m.role === "user" && m.text === first.question.trim() && !first.baseline.includes(m.id),
        )
      )
        p.thread = page.chat.thread;
      if (page.chat && p.thread === page.chat.thread)
        for (const turn of p.turns) verifyTurn(turn, page.chat, page.id, Date.now());
      p.warning =
        page.chat?.status && page.chat.status !== "ready"
          ? {
              loading:
                "页面加载等待已超时，聊天输入框仍未就绪。已保留当前网页，请检查后继续；不会重复导航或发送。",
              login_required: "请在当前网页完成 ChatGPT 登录，再明确继续。",
              challenge: "页面要求人工验证，请完成验证后继续；Agent 不会绕过安全控制。",
              error: "ChatGPT 页面报告回复错误，请核实当前消息；不会自动重新发送。",
              unavailable: "无法可靠识别 ChatGPT 当前页面，已暂停并保留进度；不会猜测发送或完成状态。",
            }[page.chat.status]
          : p.thread && page.chat?.thread !== p.thread
            ? "聊天页面发生变化，无法核对原对话，已暂停并保留进度；不会重新发送消息。"
            : p.unchanged >= (page.chat?.adapter === "chatgpt" && p.lastAction === "wait" ? 15 : 4) ||
                p.passive >= (page.chat?.adapter === "chatgpt" ? 30 : 12)
              ? "连续等待或滚动没有可验证进展，执行已暂停并保留页面；无需接管浏览器，不会重新发送消息。"
              : p.observations > p.limit
                ? `本轮已使用 ${p.observations - 1} 次观察决策，达到 ${p.limit} 次上限。请核对进度后明确继续。`
                : null;
      await tx.put("progress", p);
      return p;
    });
  }
  async resume(tx: Transaction, runId: string) {
    const p = await tx.get("progress", runId);
    if (!p) return;
    p.limit = p.observations + 32;
    p.unchanged = 0;
    p.passive = 0;
    p.warning = null;
    p.lastAction = "";
    p.blockedRepeats = 0;
    await tx.put("progress", p);
  }
}
