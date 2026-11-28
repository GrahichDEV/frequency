import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { CheckIcon, ChevronRightIcon } from "./Icons";

export type MenuItem =
  | {
      kind?: "item";
      id: string;
      label: string;
      icon?: ReactNode;
      /** Shown on the right, e.g. "converts". */
      hint?: string;
      danger?: boolean;
      checked?: boolean;
      disabled?: boolean;
      /** Two-step: the first activation swaps the label for this text, the second runs it. */
      confirm?: string;
      /** Keep the menu open afterwards (toggles such as tags). */
      keepOpen?: boolean;
      onSelect: () => void;
    }
  | { kind: "submenu"; id: string; label: string; icon?: ReactNode; items: MenuItem[] }
  | { kind: "separator"; id: string }
  | { kind: "label"; id: string; label: string }
  | {
      kind: "input";
      id: string;
      placeholder: string;
      icon?: ReactNode;
      onSubmit: (value: string) => void;
    };

export interface MenuRequest {
  /** Changes with every request, so a new right-click re-anchors the menu. */
  id: number;
  x: number;
  y: number;
  items: MenuItem[];
}

let requests = 0;

/** Opens a menu at the pointer; also stops the webview's own menu for this element. */
export function menuAt(event: ReactMouseEvent, items: MenuItem[]): MenuRequest {
  event.preventDefault();
  event.stopPropagation();
  requests += 1;
  return { id: requests, x: event.clientX, y: event.clientY, items };
}

const focusable = (item: MenuItem) =>
  item.kind !== "separator" && item.kind !== "label" && !(item.kind !== "submenu" && item.kind !== "input" && item.disabled);

const MARGIN = 6;

interface PanelProps {
  items: MenuItem[];
  /** Root: the pointer. Submenu: the parent row's rect. */
  at: { x: number; y: number } | DOMRect;
  depth: number;
  onCloseAll: () => void;
  /** Submenus only: go back to the parent (ArrowLeft / Escape). */
  onBack?: () => void;
  /** Focus the first item when the panel opens (keyboard), else just the panel. */
  focusFirst: boolean;
}

function Panel({ items, at, depth, onCloseAll, onBack, focusFirst }: PanelProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<(HTMLElement | null)[]>([]);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [active, setActive] = useState(() => (focusFirst ? items.findIndex(focusable) : -1));
  const [openSub, setOpenSub] = useState<{ index: number; viaKey: boolean; rect: DOMRect } | null>(
    null,
  );
  const [confirming, setConfirming] = useState<string | null>(null);
  const hoverTimer = useRef<number | null>(null);

  // Place inside the window: flip left/up when there is no room, then clamp.
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const { width, height } = node.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left: number;
    let top: number;
    if (at instanceof DOMRect) {
      left = at.right - 2;
      if (left + width > vw - MARGIN) left = at.left - width + 2;
      top = at.top - 6;
    } else {
      left = at.x;
      if (left + width > vw - MARGIN) left = at.x - width;
      top = at.y;
      if (top + height > vh - MARGIN) top = at.y - height;
    }
    left = Math.max(MARGIN, Math.min(left, vw - width - MARGIN));
    top = Math.max(MARGIN, Math.min(top, vh - height - MARGIN));
    setPos({ left, top });
  }, [at]);

  useEffect(() => {
    if (!pos) return;
    const row = active >= 0 ? rowRefs.current[active] : null;
    if (row) row.focus({ preventScroll: true });
    else if (!openSub) ref.current?.focus({ preventScroll: true });
    // Only when the position settles or the active row moves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos, active]);

  useEffect(
    () => () => {
      if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
    },
    [],
  );

  const move = (step: 1 | -1) => {
    if (!items.some(focusable)) return;
    let next = active;
    for (let i = 0; i < items.length; i++) {
      next = (next + step + items.length) % items.length;
      if (focusable(items[next])) break;
    }
    setActive(next);
  };

  const activate = (index: number, viaKey: boolean) => {
    const item = items[index];
    if (!item) return;
    if (item.kind === "submenu") {
      openAt(index, viaKey);
      return;
    }
    if (item.kind === "separator" || item.kind === "label" || item.kind === "input") return;
    if (item.disabled) return;
    if (item.confirm && confirming !== item.id) {
      setConfirming(item.id);
      return;
    }
    item.onSelect();
    if (!item.keepOpen) onCloseAll();
  };

  function openAt(index: number, viaKey: boolean) {
    const rect = rowRefs.current[index]?.getBoundingClientRect();
    if (rect) setOpenSub({ index, viaKey, rect });
  }

  const onKeyDown = (event: ReactKeyboardEvent) => {
    // Keys typed into a nested submenu are handled there.
    if (event.target instanceof Node && !ref.current?.contains(event.target)) return;
    // Menu keys never reach the app's player shortcuts (Space, arrows, M…).
    event.stopPropagation();
    const inInput = event.target instanceof HTMLInputElement;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(1);
        break;
      case "ArrowUp":
        event.preventDefault();
        move(-1);
        break;
      case "Home":
        if (inInput) return;
        event.preventDefault();
        setActive(items.findIndex(focusable));
        break;
      case "End": {
        if (inInput) return;
        event.preventDefault();
        const last = [...items].reverse().findIndex(focusable);
        if (last >= 0) setActive(items.length - 1 - last);
        break;
      }
      case "ArrowRight":
        if (inInput) return;
        if (items[active]?.kind === "submenu") {
          event.preventDefault();
          activate(active, true);
        }
        break;
      case "ArrowLeft":
        if (inInput) return;
        if (onBack) {
          event.preventDefault();
          onBack();
        }
        break;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        if (onBack) onBack();
        else onCloseAll();
        break;
      case "Enter":
      case " ":
        if (inInput) return;
        event.preventDefault();
        if (active >= 0) activate(active, true);
        break;
      case "Tab":
        event.preventDefault();
        move(event.shiftKey ? -1 : 1);
        break;
      default:
        break;
    }
  };

  const hoverOpen = (index: number) => {
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => {
      if (items[index]?.kind === "submenu") {
        if (openSub?.index !== index) openAt(index, false);
      } else setOpenSub(null);
    }, 120);
  };

  const sub = openSub ? items[openSub.index] : null;

  return (
    <>
      <div
        ref={ref}
        className="ctx-menu"
        role="menu"
        tabIndex={-1}
        data-depth={depth}
        style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: -9999 }}
        onKeyDown={onKeyDown}
        onContextMenu={(event) => event.preventDefault()}
      >
        {items.map((item, index) => {
          if (item.kind === "separator") return <div key={item.id} className="ctx-sep" role="separator" />;
          if (item.kind === "label") {
            return (
              <div key={item.id} className="ctx-label">
                {item.label}
              </div>
            );
          }
          if (item.kind === "input") {
            return (
              <InputRow
                key={item.id}
                item={item}
                rowRef={(node) => {
                  rowRefs.current[index] = node;
                }}
                onFocus={() => setActive(index)}
                onHover={() => hoverOpen(index)}
                onDone={onCloseAll}
              />
            );
          }
          const isSub = item.kind === "submenu";
          const danger = !isSub && item.danger;
          const armed = !isSub && confirming === item.id;
          return (
            <button
              key={item.id}
              ref={(node) => {
                rowRefs.current[index] = node;
              }}
              type="button"
              role={isSub ? "menuitem" : !isSub && item.checked !== undefined ? "menuitemcheckbox" : "menuitem"}
              aria-haspopup={isSub ? "menu" : undefined}
              aria-expanded={isSub ? openSub?.index === index : undefined}
              aria-checked={!isSub && item.checked !== undefined ? item.checked : undefined}
              tabIndex={active === index ? 0 : -1}
              disabled={!isSub && item.disabled}
              className={`ctx-item ${danger ? "is-danger" : ""} ${armed ? "is-armed" : ""} ${
                active === index ? "is-active" : ""
              } ${isSub && openSub?.index === index ? "is-open" : ""}`}
              onMouseEnter={() => {
                setActive(index);
                hoverOpen(index);
              }}
              onClick={() => activate(index, false)}
            >
              <span className="ctx-icon">{item.icon}</span>
              <span className="ctx-text">{armed && !isSub ? item.confirm : item.label}</span>
              {!isSub && item.hint ? <span className="ctx-hint">{item.hint}</span> : null}
              {!isSub && item.checked ? <CheckIcon size={13} className="ctx-check" /> : null}
              {isSub ? <ChevronRightIcon size={13} className="ctx-chevron" /> : null}
            </button>
          );
        })}
      </div>

      {sub && sub.kind === "submenu" && openSub ? (
        <Panel
          key={sub.id}
          items={sub.items}
          at={openSub.rect}
          depth={depth + 1}
          onCloseAll={onCloseAll}
          focusFirst={Boolean(openSub?.viaKey)}
          onBack={() => {
            const index = openSub!.index;
            setOpenSub(null);
            setActive(index);
            rowRefs.current[index]?.focus({ preventScroll: true });
          }}
        />
      ) : null}
    </>
  );
}

function InputRow({
  item,
  rowRef,
  onFocus,
  onHover,
  onDone,
}: {
  item: Extract<MenuItem, { kind: "input" }>;
  rowRef: (node: HTMLInputElement | null) => void;
  onFocus: () => void;
  onHover: () => void;
  onDone: () => void;
}) {
  const [value, setValue] = useState("");
  const submit = () => {
    const trimmed = value.trim();
    if (!trimmed) return;
    item.onSubmit(trimmed);
    onDone();
  };
  return (
    <div className="ctx-input" onMouseEnter={onHover}>
      <span className="ctx-icon">{item.icon}</span>
      <input
        ref={rowRef}
        value={value}
        placeholder={item.placeholder}
        aria-label={item.placeholder}
        spellCheck={false}
        onFocus={onFocus}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            submit();
          }
        }}
      />
    </div>
  );
}

/**
 * The one context menu. Rendered by the app shell; closes on Esc, a click
 * outside, scrolling, resizing or the window losing focus.
 */
export function ContextMenu({ request, onClose }: { request: MenuRequest; onClose: () => void }) {
  const close = useCallback(() => onClose(), [onClose]);

  useEffect(() => {
    const inside = (target: EventTarget | null) =>
      target instanceof Element && Boolean(target.closest(".ctx-menu"));
    const onPointerDown = (event: PointerEvent) => {
      if (!inside(event.target)) close();
    };
    const onScroll = (event: Event) => {
      if (!inside(event.target)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !inside(event.target)) close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [close]);

  // Give focus back to where it was once the menu goes.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    return () => {
      if (previous && document.contains(previous)) previous.focus({ preventScroll: true });
    };
  }, []);

  const at = useRef({ x: request.x, y: request.y }).current;
  return (
    <div className="ctx-layer">
      <Panel items={request.items} at={at} depth={0} onCloseAll={close} focusFirst={false} />
    </div>
  );
}
