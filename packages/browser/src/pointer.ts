import { setTimeout as delay } from "node:timers/promises";
import type { ElementHandle, JSHandle, Page } from "playwright";

interface Overlay {
  host: HTMLDivElement;
  ripple: HTMLDivElement;
}
interface Pointer {
  x: number;
  y: number;
  overlay: JSHandle<Overlay> | null;
}
const pointers = new WeakMap<Page, Pointer>();

// A floating widget may cover only the center of a control. Use an exposed
// point inside the same bound element; never force a click through an overlay.
export function visibleClickPosition(node: Element): { x: number; y: number } | undefined {
  const rect = node.getBoundingClientRect();
  for (const x of [0.5, 0.15, 0.85, 0.3, 0.7])
    for (const y of [0.5, 0.25, 0.75]) {
      const hit = document.elementFromPoint(rect.x + rect.width * x, rect.y + rect.height * y);
      if (hit && (hit === node || node.contains(hit)))
        return { x: rect.width * x - node.clientLeft, y: rect.height * y - node.clientTop };
    }
  return undefined;
}

// Agent-owned decoration, excluded from page text and accessibility targets.
// Closed shadow DOM keeps the page's CSS from changing the pointer's shape.
function createOverlay(): Overlay {
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.setAttribute("data-agent-pointer", "");
  host.style.cssText =
    "position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483647;contain:layout style;";
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.innerHTML = `<style>
    svg { position:absolute;left:-3px;top:-2px;width:26px;height:32px;filter:drop-shadow(0 2px 3px #0006) }
    .ripple { position:absolute;left:-15px;top:-15px;width:30px;height:30px;border:2px solid #5368ff;border-radius:50%;opacity:0;box-sizing:border-box }
  </style><div class="ripple"></div><svg viewBox="0 0 26 32" xmlns="http://www.w3.org/2000/svg"><path d="M4 3L4 25L10 19L15 29L20 26L15 17L23 17Z" fill="#5368ff" stroke="white" stroke-width="2" stroke-linejoin="round"/></svg>`;
  const ripple = shadow.querySelector<HTMLDivElement>(".ripple");
  if (!ripple) throw new Error("pointer_unavailable");
  document.documentElement.append(host);
  return { host, ripple };
}

async function paint(page: Page, pointer: Pointer): Promise<void> {
  try {
    if (pointer.overlay && !(await pointer.overlay.evaluate(({ host }) => host.isConnected))) {
      await pointer.overlay.dispose();
      pointer.overlay = null;
    }
  } catch {
    pointer.overlay = null;
  }
  try {
    pointer.overlay ??= await page.evaluateHandle(createOverlay);
    await pointer.overlay.evaluate(
      ({ host }, { x, y }) => {
        host.style.display = "block";
        host.style.transform = `translate(${x}px,${y}px)`;
      },
      { x: pointer.x, y: pointer.y },
    );
  } catch {
    /* Visual decoration must never decide whether an action succeeded. */
  }
}

export async function moveAgentPointer(
  page: Page,
  element: ElementHandle<Element>,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<void> {
  signal.throwIfAborted();
  await element.scrollIntoViewIfNeeded({ timeout: Math.max(1, Math.min(2000, deadlineAt - Date.now())) });
  const box = await element.boundingBox();
  if (!box || deadlineAt - Date.now() < 450) return;
  const pointer = pointers.get(page) ?? { x: 0, y: 0, overlay: null };
  pointers.set(page, pointer);
  const start = { x: pointer.x, y: pointer.y };
  const target = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  for (let step = 1; step <= 10; step++) {
    signal.throwIfAborted();
    if (deadlineAt - Date.now() < 100) return;
    pointer.x = start.x + ((target.x - start.x) * step) / 10;
    pointer.y = start.y + ((target.y - start.y) * step) / 10;
    await page.mouse.move(pointer.x, pointer.y);
    await paint(page, pointer);
    await delay(25, undefined, { signal });
  }
}

export async function clickAgentPointer(page: Page): Promise<void> {
  await pointers
    .get(page)
    ?.overlay?.evaluate(({ host, ripple }) => {
      if (host.isConnected)
        ripple.animate(
          [
            { opacity: 0.9, transform: "scale(.3)" },
            { opacity: 0, transform: "scale(1.8)" },
          ],
          { duration: 450 },
        );
    })
    .catch(() => {});
}

export async function hideAgentPointer(page: Page): Promise<void> {
  await pointers
    .get(page)
    ?.overlay?.evaluate(({ host }) => {
      host.style.display = "none";
    })
    .catch(() => {});
}
