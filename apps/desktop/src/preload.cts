import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBounds, DesktopCommand } from "./protocol.ts";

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
});
