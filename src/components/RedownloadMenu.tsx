import { useEffect, useRef } from "react";
import type { Mode, Track } from "../types";

export const REDOWNLOAD_OPTIONS: { mode: Mode; quality: string; hint: string }[] = [
  { mode: "mp3", quality: "320", hint: "MP3 · 320 kbps" },
  { mode: "mp4", quality: "best", hint: "MP4 · Best" },
  { mode: "mp4", quality: "2160", hint: "MP4 · 4K (2160p)" },
  { mode: "mp4", quality: "1440", hint: "MP4 · 1440p" },
  { mode: "mp4", quality: "1080", hint: "MP4 · 1080p" },
  { mode: "mp4", quality: "720", hint: "MP4 · 720p" },
  { mode: "mp4", quality: "480", hint: "MP4 · 480p" },
];

/** Re-download a track in another format or quality, replacing the old file. */
export function RedownloadMenu({
  track,
  onPick,
  onClose,
}: {
  track: Track;
  onPick: (mode: Mode, quality: string) => void;
  onClose: () => void;
}) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [onClose]);

  return (
    <div className="pl-menu redl-menu" ref={wrapperRef} onClick={(event) => event.stopPropagation()}>
      <p className="pl-menu-title">Download again</p>
      <div className="pl-menu-list">
        {REDOWNLOAD_OPTIONS.map((option) => {
          const same = option.mode === track.mode;
          return (
            <button
              key={`${option.mode}-${option.quality}`}
              type="button"
              className="pl-menu-item"
              onClick={() => onPick(option.mode, option.quality)}
            >
              <span className="redl-hint">{option.hint}</span>
              <span className="redl-kind">{same ? "same format" : "converts"}</span>
            </button>
          );
        })}
      </div>
      <p className="redl-note">The old file is deleted once the new download finishes.</p>
    </div>
  );
}
