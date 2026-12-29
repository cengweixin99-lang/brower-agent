export type DesktopControlMode = "idle" | "agent" | "paused" | "human" | "quarantined";
export interface DesktopTab {
  id: number;
  title: string;
  url: string;
  loading: boolean;
  error: string | null;
}
export interface DesktopState {
  tabs: DesktopTab[];
  activeId: number;
  canGoBack: boolean;
  canGoForward: boolean;
  agentOwned: boolean;
  humanControlled: boolean;
  controlMode?: DesktopControlMode;
  lastUserInputAt?: number;
}
export type DesktopCommand =
  | { type: "new" | "back" | "forward" | "reload" | "home" }
  | { type: "select" | "close"; id: number }
  | { type: "navigate"; url: string }
  | { type: "focusSession"; browserSessionId: string; url: string | null; profileId?: string };
export interface DesktopBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}
export function sameDesktopBounds(a: DesktopBounds | null, b: DesktopBounds): boolean {
  if (!a) return false;
  if (a.visible !== b.visible) return false;
  if (!a.visible) return true;
  return (
    Math.round(a.x) === Math.round(b.x) &&
    Math.round(a.y) === Math.round(b.y) &&
    Math.round(a.width) === Math.round(b.width) &&
    Math.round(a.height) === Math.round(b.height)
  );
}
export interface DesktopNotification {
  title: string;
  body: string;
  conversationId?: string | undefined;
}
export interface DesktopBridge {
  state(): Promise<DesktopState>;
  command(command: DesktopCommand): Promise<DesktopState>;
  bounds(bounds: DesktopBounds): void;
  onTakeoverRequest?(listener: (sessionId: string) => void): () => void;
  notify?(payload: DesktopNotification): Promise<boolean>;
  onFocusConversation?(listener: (conversationId: string) => void): () => void;
  pickDirectory?(): Promise<string | null>;
  revealPath?(targetPath: string): Promise<boolean>;
  focusUi?(): void;
}
export const HUMAN_TAKEOVER_AUTO_RESUME_IDLE_MS = 4500;
export interface AutoResumeHumanTakeoverInput {
  autoResumeOnIdle: boolean;
  isLoginHandoff: boolean;
  humanControlled: boolean;
  canResumeAgent: boolean;
  controlBusy: boolean;
  lastUserInputAt: number;
  now: number;
  lastResumedInputAt?: number | null;
  resumedInTakeover?: boolean;
  idleMs?: number;
}
export function shouldAutoResumeHumanTakeover(input: AutoResumeHumanTakeoverInput): boolean {
  if (
    !input.autoResumeOnIdle ||
    input.isLoginHandoff ||
    !input.humanControlled ||
    !input.canResumeAgent ||
    input.controlBusy ||
    input.resumedInTakeover
  ) {
    return false;
  }
  if (!Number.isFinite(input.lastUserInputAt) || input.lastUserInputAt <= 0) {
    return false;
  }
  if (
    typeof input.lastResumedInputAt === "number" &&
    Number.isFinite(input.lastResumedInputAt) &&
    input.lastResumedInputAt >= input.lastUserInputAt
  ) {
    return false;
  }
  if (!Number.isFinite(input.now)) {
    return false;
  }
  const idleMs = input.idleMs ?? HUMAN_TAKEOVER_AUTO_RESUME_IDLE_MS;
  return input.now - input.lastUserInputAt >= idleMs;
}
export interface VisibleSessionBlockInput {
  visibleSessionId: string | null;
  controls: ReadonlyMap<string, { readonly mode: DesktopControlMode }>;
  activeTabId: number;
  ownedTabIds: ReadonlySet<number>;
}
export function isVisibleSessionBlocked(input: VisibleSessionBlockInput): boolean {
  const mode = input.visibleSessionId ? input.controls.get(input.visibleSessionId)?.mode : undefined;
  if (mode === "agent" || mode === "paused" || mode === "quarantined") return true;
  return input.activeTabId > 0 && input.ownedTabIds.has(input.activeTabId);
}
export const DESKTOP_NOTIFICATION_TITLE_MAX = 100;
export const DESKTOP_NOTIFICATION_BODY_MAX = 240;
const UUID_PATTERN = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
export function isDesktopUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}
function cleanNotificationText(raw: string, maxLength: number): string {
  let out = "";
  let prevSpace = false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      if (out.length > 0 && !prevSpace) {
        out += " ";
        prevSpace = true;
      }
      continue;
    }
    out += raw[i];
    prevSpace = false;
  }
  const trimmed = out.trim();
  if (trimmed.length <= maxLength) return trimmed;
  let end = maxLength;
  const last = trimmed.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return trimmed.slice(0, end).trimEnd();
}
export function sanitizeDesktopNotification(input: unknown): DesktopNotification {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Invalid notification");
  }
  const record = input as Record<string, unknown>;
  if (typeof record.title !== "string") throw new Error("Invalid notification title");
  if (typeof record.body !== "string") throw new Error("Invalid notification body");
  const title = cleanNotificationText(record.title, DESKTOP_NOTIFICATION_TITLE_MAX);
  if (!title) throw new Error("Invalid notification title");
  const body = cleanNotificationText(record.body, DESKTOP_NOTIFICATION_BODY_MAX);
  if (record.conversationId === undefined) {
    return { title, body };
  }
  if (typeof record.conversationId !== "string") {
    throw new Error("Invalid notification conversationId");
  }
  const conversationId = record.conversationId.trim();
  if (!isDesktopUuid(conversationId)) {
    throw new Error("Invalid notification conversationId");
  }
  return { title, body, conversationId: conversationId.toLowerCase() };
}
export const AGENT_MAX_TABS_PER_SESSION = 5;
export const UNEXPECTED_DESTROY_WINDOW_MS = 30_000;
export const UNEXPECTED_DESTROY_THRESHOLD = 3;
export const UNEXPECTED_DESTROY_COOLDOWN_MS = 30_000;

export class UnexpectedTabDestroyTracker {
  private readonly events = new Map<string, number[]>();
  private readonly throttledUntil = new Map<string, number>();
  private readonly windowMs: number;
  private readonly threshold: number;
  private readonly cooldownMs: number;

  constructor(
    windowMs = UNEXPECTED_DESTROY_WINDOW_MS,
    threshold = UNEXPECTED_DESTROY_THRESHOLD,
    cooldownMs = UNEXPECTED_DESTROY_COOLDOWN_MS,
  ) {
    this.windowMs = windowMs;
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
  }

  record(sessionId: string, now = Date.now()): { recentCount: number; throttled: boolean } {
    const cutoff = now - this.windowMs;
    const recent = (this.events.get(sessionId) ?? []).filter((ts) => ts >= cutoff);
    recent.push(now);
    this.events.set(sessionId, recent);
    const throttled = recent.length >= this.threshold;
    if (throttled) {
      this.throttledUntil.set(sessionId, now + this.cooldownMs);
    }
    return { recentCount: recent.length, throttled };
  }

  isThrottled(sessionId: string, now = Date.now()): boolean {
    const until = this.throttledUntil.get(sessionId);
    if (until === undefined) return false;
    if (now >= until) {
      this.throttledUntil.delete(sessionId);
      const cutoff = now - this.windowMs;
      const recent = (this.events.get(sessionId) ?? []).filter((ts) => ts >= cutoff);
      if (recent.length > 0) this.events.set(sessionId, recent);
      else this.events.delete(sessionId);
      return false;
    }
    return true;
  }

  clear(sessionId: string): void {
    this.events.delete(sessionId);
    this.throttledUntil.delete(sessionId);
  }
}
export function normalizeTabUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    parsed.hash = "";
    if (parsed.pathname !== "/" && parsed.pathname.endsWith("/")) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    return parsed.href;
  } catch {
    return raw.trim();
  }
}
export function browserUrl(input: string): string {
  const value = input.trim();
  if (!value || value.length > 4096) throw new Error("请输入网址或搜索内容");
  const explicit = /^[a-z][a-z\d+.-]*:/i.test(value);
  const raw = explicit
    ? value
    : /^[^\s/]+\.[^\s]+/.test(value)
      ? `https://${value}`
      : `https://www.bing.com/search?q=${encodeURIComponent(value)}`;
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("仅支持不含账号密码的 HTTP(S) 网址");
  return url.href;
}
