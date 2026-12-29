import type { Page } from "playwright";

// Scroll the visible reading pane, not necessarily the document (chat apps and
// dashboards commonly lock the body). Keep selection independent of direction:
// reaching the end must not silently start scrolling a sidebar instead.
export async function scrollPage(page: Page, direction: "up" | "down", pixels: number): Promise<string> {
  const result = await page.evaluate(
    ({ direction, pixels }) => {
      const root = document.scrollingElement ?? document.documentElement;
      let selected = root;
      const rootOverflow = Math.max(0, root.scrollHeight - root.clientHeight);
      // Modern SPA forms often have a tiny accidental document overflow (e.g. 10-40px)
      // while the real scrollable content lives in an inner overflow container.
      let best = rootOverflow > 80 ? innerWidth * innerHeight : rootOverflow > 1 ? 1 : 0;
      const roots: (Document | ShadowRoot)[] = [document];
      let inspected = 0;
      for (const scope of roots) {
        for (const node of scope.querySelectorAll("*")) {
          if (++inspected > 20_000) break;
          if (node.shadowRoot) roots.push(node.shadowRoot);
          if (node === root || node.matches("textarea,input,[contenteditable]:not([contenteditable=false])"))
            continue;
          if (node.closest("[hidden],[inert],[aria-hidden=true]")) continue;
          const style = getComputedStyle(node);
          if (!/^(auto|scroll|overlay)$/.test(style.overflowY) || style.visibility !== "visible") continue;
          if (node.clientHeight < 80 || node.scrollHeight <= node.clientHeight + 1) continue;
          const box = node.getBoundingClientRect();
          const left = Math.max(0, box.left);
          const right = Math.min(innerWidth, box.right);
          const top = Math.max(0, box.top);
          const bottom = Math.min(innerHeight, box.bottom);
          if (right <= left || bottom <= top) continue;
          const hit = scope.elementFromPoint((left + right) / 2, (top + bottom) / 2);
          if (!hit || !node.contains(hit)) continue; // Hidden behind another pane or overlay.
          const area = (right - left) * (bottom - top);
          const score = area * (node.closest("main,[role=main],[role=dialog]") ? 2 : 1);
          if (score > best) {
            best = score;
            selected = node;
          }
        }
        if (inspected > 20_000) break;
      }
      const before = selected.scrollTop;
      selected.scrollBy({ top: direction === "down" ? pixels : -pixels, behavior: "instant" });
      const position = selected.scrollTop;
      const maximum = Math.max(0, selected.scrollHeight - selected.clientHeight);
      return {
        kind: "scroll",
        container: selected === root ? "document" : "pane",
        position,
        maximum,
        moved: Math.abs(position - before) > 0.5,
        atBoundary: direction === "down" ? position >= maximum - 1 : position <= 1,
      };
    },
    { direction, pixels },
  );
  return JSON.stringify(result);
}
