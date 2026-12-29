import { webFrame } from "electron";

// Untrusted web pages (e.g. anti-bot or DevTools-detection scripts) must not be
// able to destroy managed Electron WebContentsView tabs via window.close().
// Lock both window.close and Window.prototype.close in the main world before any
// page script runs; main-process closures invoke webContents.close() directly and
// remain unaffected.
const CLOSE_GUARD_SCRIPT = `(() => {
  try {
    const ownDesc = Object.getOwnPropertyDescriptor(globalThis, "close");
    const proto = typeof Window !== "undefined" ? Window.prototype : null;
    const protoDesc = proto ? Object.getOwnPropertyDescriptor(proto, "close") : undefined;
    if (
      ownDesc &&
      ownDesc.configurable === false &&
      ownDesc.writable === false &&
      (!proto || (protoDesc && protoDesc.configurable === false && protoDesc.writable === false))
    ) {
      return;
    }
    const noopClose = function close() {};
    for (const target of [globalThis, proto]) {
      if (!target) continue;
      const desc = Object.getOwnPropertyDescriptor(target, "close");
      if (desc && !desc.configurable && !desc.writable) continue;
      if (!desc || desc.configurable) {
        Object.defineProperty(target, "close", {
          value: noopClose,
          writable: false,
          enumerable: desc ? desc.enumerable : true,
          configurable: false,
        });
      } else if (desc.writable) {
        target.close = noopClose;
      }
    }
  } catch {
    /* Keep page execution functional if a frame has a restricted global. */
  }
})();`;

void webFrame.executeJavaScript(CLOSE_GUARD_SCRIPT).catch(() => {});
