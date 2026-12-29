import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBounds, DesktopCommand, DesktopNotification } from "./protocol.ts";

contextBridge.exposeInMainWorld("desktopBrowser", {
  state: () => ipcRenderer.invoke("browser:state"),
  command: (command: DesktopCommand) => ipcRenderer.invoke("browser:command", command),
  bounds: (bounds: DesktopBounds) => ipcRenderer.send("browser:bounds", bounds),
  onTakeoverRequest: (listener: (sessionId: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, sessionId: unknown) => {
      if (typeof sessionId === "string") listener(sessionId);
    };
    ipcRenderer.on("browser:takeover-request", handler);
    return () => {
      ipcRenderer.off("browser:takeover-request", handler);
    };
  },
  notify: (payload: DesktopNotification): Promise<boolean> =>
    ipcRenderer.invoke("desktop-browser:notify", payload),
  onFocusConversation: (listener: (conversationId: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, conversationId: unknown) => {
      if (typeof conversationId === "string") listener(conversationId);
    };
    ipcRenderer.on("desktop-browser:focus-conversation", handler);
    return () => {
      ipcRenderer.off("desktop-browser:focus-conversation", handler);
    };
  },
  pickDirectory: (): Promise<string | null> => ipcRenderer.invoke("desktop-browser:pick-directory"),
  revealPath: (targetPath: string): Promise<boolean> =>
    ipcRenderer.invoke("desktop-browser:reveal-path", targetPath),
  focusUi: () => ipcRenderer.send("desktop-browser:focus-ui"),
});
