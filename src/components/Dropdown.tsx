import { useEffect, useRef, useState } from "react";
import { CheckIcon, ChevronDownIcon } from "./Icons";

export interface DropdownOption {
  value: string;
  label: string;
}

interface Props {
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  align?: "start" | "end";
  disabled?: boolean;
  className?: string;
}

/** App-styled select: a pill button with a floating list, keyboard accessible. */
export function Dropdown({
  value,
  options,
  onChange,
  ariaLabel,
  align = "end",
  disabled,
  className,
}: Props) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const current = options.find((option) => option.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    setActive(Math.max(0, options.findIndex((option) => option.value === value)));

    const onPointerDown = (event: PointerEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, options, value]);

  const commit = (index: number) => {
    const option = options[index];
    if (!option) return;
    onChange(option.value);
    setOpen(false);
  };

  return (
    <div className={`dd ${className ?? ""}`} ref={wrapperRef}>
      <button
        type="button"
        className={`dd-btn ${open ? "is-open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${ariaLabel}: ${current?.label ?? ""}`}
        disabled={disabled}
        onClick={() => setOpen((isOpen) => !isOpen)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            if (!open) setOpen(true);
            else setActive((index) => Math.min(options.length - 1, index + 1));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) setOpen(true);
            else setActive((index) => Math.max(0, index - 1));
          } else if (event.key === "Enter" || event.key === " ") {
            if (open) {
              event.preventDefault();
              commit(active);
            }
          } else if (event.key === "Escape" && open) {
            setOpen(false);
          }
        }}
      >
        <span>{current?.label}</span>
        <ChevronDownIcon size={12} className={`dd-chev ${open ? "is-open" : ""}`} />
      </button>

      {open ? (
        <div className={`dd-menu dd-menu-${align}`} role="listbox" aria-label={ariaLabel}>
          {options.map((option, index) => (
            <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === value}
              className={`dd-item ${option.value === value ? "is-selected" : ""} ${
                index === active ? "is-active" : ""
              }`}
              onMouseEnter={() => setActive(index)}
              onClick={() => commit(index)}
            >
              <span>{option.label}</span>
              {option.value === value ? <CheckIcon size={13} className="dd-check" /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
