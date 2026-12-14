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
  controlMode?: "idle" | "agent" | "paused" | "human" | "quarantined";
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
export interface DesktopBridge {
  state(): Promise<DesktopState>;
  command(command: DesktopCommand): Promise<DesktopState>;
  bounds(bounds: DesktopBounds): void;
  onTakeoverRequest?(listener: (sessionId: string) => void): () => void;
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
