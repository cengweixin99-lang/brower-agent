import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon, type IconName } from "../ui.tsx";

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: IconName;
  danger?: boolean;
  disabled?: boolean;
  hint?: string;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
  ariaLabel?: string;
}

export interface ContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
}

const VIEWPORT_PADDING = 8;

export function ContextMenu({ menu, onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [occludesBrowser, setOccludesBrowser] = useState(false);

  useLayoutEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 188;
    const height = el?.offsetHeight ?? 160;
    const maxLeft = Math.max(VIEWPORT_PADDING, window.innerWidth - width - VIEWPORT_PADDING);
    const maxTop = Math.max(VIEWPORT_PADDING, window.innerHeight - height - VIEWPORT_PADDING);
    const left = Math.max(VIEWPORT_PADDING, Math.min(menu.x, maxLeft));
    const top = Math.max(VIEWPORT_PADDING, Math.min(menu.y, maxTop));
    setPosition({ left, top });

    const viewportEl = document.querySelector(".desktop-browser-viewport");
    if (viewportEl) {
      const browserRect = viewportEl.getBoundingClientRect();
      const overlaps =
        browserRect.width > 0 &&
        browserRect.height > 0 &&
        left < browserRect.right &&
        left + width > browserRect.left &&
        top < browserRect.bottom &&
        top + height > browserRect.top;
      setOccludesBrowser(overlaps);
    } else {
      setOccludesBrowser(false);
    }
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    const firstEnabled = el?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
    firstEnabled?.focus();

    const handlePointerDown = (event: PointerEvent) => {
      if (el && event.target instanceof Node && el.contains(event.target)) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (!el) return;
      const buttons = Array.from(
        el.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'),
      );
      if (buttons.length === 0) return;
      const currentIndex =
        document.activeElement instanceof HTMLButtonElement ? buttons.indexOf(document.activeElement) : -1;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        const next = buttons[(currentIndex + 1 + buttons.length) % buttons.length];
        next?.focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const prev = buttons[(currentIndex - 1 + buttons.length) % buttons.length];
        prev?.focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        buttons[0]?.focus();
      } else if (event.key === "End") {
        event.preventDefault();
        buttons[buttons.length - 1]?.focus();
      } else if (event.key === "Tab") {
        onClose();
      }
    };
    const handleDismiss = () => onClose();

    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleDismiss);
    window.addEventListener("blur", handleDismiss);
    window.addEventListener("scroll", handleDismiss, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleDismiss);
      window.removeEventListener("blur", handleDismiss);
      window.removeEventListener("scroll", handleDismiss, true);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const style: CSSProperties = {
    left: `${position.left}px`,
    top: `${position.top}px`,
  };

  return (
    <div
      ref={menuRef}
      className="wb-context-menu"
      role="menu"
      aria-label={menu.ariaLabel ?? "快捷操作菜单"}
      data-browser-occlude={occludesBrowser ? "true" : undefined}
      style={style}
      onContextMenu={(event) => event.preventDefault()}
    >
      {menu.items.map((item) => (
        <div key={item.id} className="wb-context-menu-entry">
          {item.separatorBefore && <hr className="wb-context-menu-sep" />}
          <button
            type="button"
            role="menuitem"
            className="wb-context-menu-item"
            data-danger={item.danger ? "true" : undefined}
            disabled={item.disabled}
            title={item.hint}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect();
            }}
          >
            {item.icon && <Icon name={item.icon} className="wb-context-menu-icon" />}
            <span className="wb-context-menu-label">{item.label}</span>
            {item.hint && <span className="wb-context-menu-hint">{item.hint}</span>}
          </button>
        </div>
      ))}
    </div>
  );
}
