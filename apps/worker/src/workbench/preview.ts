import type { PreviewPart } from "@pba/contracts/preview";

// Coalesce only within the same message. A new turn must not discard an older one.
export function previewPublisher(url: string, token: string, runId: string, epoch: number) {
  const pending = new Map<string, PreviewPart>();
  let active: Promise<void> | undefined;
  let closed = false;
  const abort = new AbortController();
  function pump(): Promise<void> {
    if (active) return active;
    active = (async () => {
      while (pending.size && !abort.signal.aborted) {
        const part = pending.values().next().value;
        if (!part) break;
        pending.delete(part.messageId);
        try {
          const response = await fetch(`${url}/internal/preview`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ runId, epoch, ...part }),
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]),
          });
          await response.body?.cancel();
        } catch {
          /* Preview failure never fails the execution. */
        }
      }
    })().finally(() => {
      active = undefined;
    });
    return active;
  }
  const timer = setInterval(() => {
    if (pending.size) void pump();
  }, 100);
  return {
    update(part: PreviewPart) {
      if (!closed) pending.set(part.messageId, { ...part, text: part.text.slice(0, 12000) });
    },
    async close() {
      closed = true;
      clearInterval(timer);
      // Drain final snapshots before completion invalidates the epoch. One
      // bounded deadline for the whole drain, not one timeout per message.
      const deadline = setTimeout(() => abort.abort(), 2000);
      try {
        await pump();
      } finally {
        clearTimeout(deadline);
        abort.abort();
        pending.clear();
      }
    },
  };
}
