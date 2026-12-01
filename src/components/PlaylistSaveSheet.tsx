import { useEffect, useMemo, useRef, useState } from "react";
import type { LibraryItem, Mode, Playlist, PlaylistEntry, PlaylistInfo } from "../types";
import { formatDuration } from "../lib/format";
import { Dropdown } from "./Dropdown";
import { CheckIcon, CloseIcon, FilmIcon, MusicIcon, Spinner } from "./Icons";
import { MP3_QUALITIES, MP4_QUALITIES } from "./TitleBar";

export interface PlaylistSaveRequest {
  info: PlaylistInfo;
  /** Chosen entries in source order (entries already in the library included). */
  entries: PlaylistEntry[];
  mode: Mode;
  quality: string;
  /** Where the entries go in Frequency, or null for "don't make a playlist". */
  playlist: { name: string; existingId: string | null } | null;
}

interface Props {
  info: PlaylistInfo | null;
  error: string | null;
  defaultMode: Mode;
  defaultQuality: string;
  ffmpegAvailable: boolean;
  playlists: Playlist[];
  findInLibrary: (entry: PlaylistEntry, mode: Mode) => LibraryItem | null;
  onClose: () => void;
  onRetry: () => void;
  onSave: (request: PlaylistSaveRequest) => void;
  /** Set while an add-on can play links: adds the chosen entries for streaming instead. */
  onStream?: (request: PlaylistSaveRequest) => void;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** "Save playlist": pick entries, format and the Frequency playlist they land in. */
export function PlaylistSaveSheet({
  info,
  error,
  defaultMode,
  defaultQuality,
  ffmpegAvailable,
  playlists,
  findInLibrary,
  onClose,
  onRetry,
  onSave,
  onStream,
}: Props) {
  const [mode, setMode] = useState<Mode>(defaultMode === "mp3" && !ffmpegAvailable ? "mp4" : defaultMode);
  const [quality, setQuality] = useState(defaultQuality);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [makePlaylist, setMakePlaylist] = useState(true);
  const [name, setName] = useState("");
  const [addToExisting, setAddToExisting] = useState(true);
  const sheetRef = useRef<HTMLDivElement | null>(null);

  // Everything reachable starts checked once the list arrives.
  useEffect(() => {
    if (!info) return;
    setSelected(new Set(info.entries.filter((entry) => entry.available).map((entry) => entry.index)));
    setName(info.title);
  }, [info]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  useEffect(() => {
    sheetRef.current?.focus();
  }, []);

  const changeMode = (next: Mode) => {
    if (next === mode) return;
    setMode(next);
    // Keep the title bar's choice when switching back to its format.
    setQuality(next === defaultMode ? defaultQuality : next === "mp3" ? "320" : "1080");
  };

  const owned = useMemo(() => {
    const map = new Map<number, LibraryItem>();
    for (const entry of info?.entries ?? []) {
      const hit = entry.available ? findInLibrary(entry, mode) : null;
      if (hit) map.set(entry.index, hit);
    }
    return map;
  }, [info, findInLibrary, mode]);

  const available = info?.entries.filter((entry) => entry.available) ?? [];
  const unavailableCount = (info?.entries.length ?? 0) - available.length;
  const chosen = available.filter((entry) => selected.has(entry.index));
  const toDownload = chosen.filter((entry) => !owned.has(entry.index)).length;
  const ownedChosen = chosen.length - toDownload;

  const existing = playlists.find((playlist) => sameName(playlist.name, name)) ?? null;
  const trimmedName = name.trim();
  const playlistOk = !makePlaylist || trimmedName.length > 0;

  const actionLabel =
    toDownload > 0
      ? `Save ${toDownload} ${toDownload === 1 ? "item" : "items"}`
      : makePlaylist && chosen.length > 0
        ? existing && addToExisting
          ? "Add to playlist"
          : "Create playlist"
        : "Save 0 items";
  const canSave = Boolean(info) && chosen.length > 0 && playlistOk && (toDownload > 0 || makePlaylist);

  const toggle = (index: number) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });

  const request = (): PlaylistSaveRequest | null =>
    info
      ? {
          info,
          entries: chosen,
          mode,
          quality,
          playlist: makePlaylist
            ? { name: trimmedName, existingId: existing && addToExisting ? existing.id : null }
            : null,
        }
      : null;
  const canStream = Boolean(info) && chosen.length > 0 && playlistOk;
  const stream = () => {
    const next = request();
    if (next && canStream && onStream) onStream(next);
  };

  const save = () => {
    if (!info || !canSave) return;
    onSave({
      info,
      entries: chosen,
      mode,
      quality,
      playlist: makePlaylist
        ? { name: trimmedName, existingId: existing && addToExisting ? existing.id : null }
        : null,
    });
  };

  const qualityOptions = mode === "mp4" ? MP4_QUALITIES : MP3_QUALITIES;

  return (
    <div
      className="pls-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="pls-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Save playlist"
        tabIndex={-1}
        ref={sheetRef}
      >
        <header className="pls-head">
          <div className="pls-head-text">
            <span className="pls-kicker">Save playlist</span>
            <h2 className="pls-title">{info ? info.title : error ? "Could not open this playlist" : "Opening the playlist…"}</h2>
            {info ? (
              <span className="pls-sub">
                {[info.uploader, `${info.count} ${info.count === 1 ? "item" : "items"}`]
                  .filter(Boolean)
                  .join(" · ")}
                {unavailableCount > 0 ? ` · ${unavailableCount} unavailable` : ""}
              </span>
            ) : null}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <CloseIcon size={14} />
          </button>
        </header>

        {!info && !error ? (
          <div className="pls-state">
            <Spinner size={22} />
            <span>Reading the list of items…</span>
          </div>
        ) : null}

        {error ? (
          <div className="pls-state pls-state-error">
            <p>{error}</p>
            <p className="pls-hint">Check that the link opens in a browser and the playlist is public.</p>
            <div className="pls-state-actions">
              <button type="button" className="btn btn-quiet btn-sm" onClick={onClose}>
                Close
              </button>
              <button type="button" className="btn btn-accent btn-sm" onClick={onRetry}>
                Try again
              </button>
            </div>
          </div>
        ) : null}

        {info ? (
          <>
            <div className="pls-toolbar">
              <span className="pls-count">
                {chosen.length} of {available.length} selected
                {ownedChosen > 0 ? ` · ${ownedChosen} already in your library` : ""}
              </span>
              <button
                type="button"
                className="pls-link"
                onClick={() => setSelected(new Set(available.map((entry) => entry.index)))}
              >
                Select all
              </button>
              <button type="button" className="pls-link" onClick={() => setSelected(new Set())}>
                None
              </button>
            </div>

            {info.note ? <p className="pls-note">{info.note}</p> : null}

            <ul className="pls-list" role="listbox" aria-multiselectable="true" aria-label="Playlist items">
              {info.entries.map((entry) => {
                const inLibrary = owned.has(entry.index);
                const on = entry.available && selected.has(entry.index);
                return (
                  <li key={entry.index}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={on}
                      className={`pls-row ${on ? "is-on" : ""} ${entry.available ? "" : "is-off"}`}
                      disabled={!entry.available}
                      onClick={() => toggle(entry.index)}
                    >
                      <span className={`pls-check ${on ? "is-on" : ""}`} aria-hidden="true">
                        {on ? <CheckIcon size={12} /> : null}
                      </span>
                      <span className="pls-pos">{entry.index}</span>
                      <span className="pls-thumb">
                        {entry.thumbnail && entry.available ? (
                          <img src={entry.thumbnail} alt="" loading="lazy" referrerPolicy="no-referrer" />
                        ) : mode === "mp3" ? (
                          <MusicIcon size={14} />
                        ) : (
                          <FilmIcon size={14} />
                        )}
                      </span>
                      <span className="pls-row-title">{entry.title}</span>
                      {!entry.available ? (
                        <span className="pls-tag">Unavailable</span>
                      ) : inLibrary ? (
                        <span className="pls-tag pls-tag-owned">In your library</span>
                      ) : null}
                      <span className="pls-dur">{entry.duration ? formatDuration(entry.duration) : ""}</span>
                    </button>
                  </li>
                );
              })}
            </ul>

            <div className="pls-options">
              <div className="pls-option-row">
                <span className="pls-label">Format</span>
                <div className="titlebar-seg">
                  <button type="button" className={mode === "mp4" ? "is-on" : ""} onClick={() => changeMode("mp4")}>
                    MP4
                  </button>
                  <button
                    type="button"
                    className={mode === "mp3" ? "is-on" : ""}
                    onClick={() => changeMode("mp3")}
                    disabled={!ffmpegAvailable}
                  >
                    MP3
                  </button>
                </div>
                <Dropdown
                  value={quality}
                  options={qualityOptions}
                  onChange={setQuality}
                  ariaLabel="Quality"
                  align="start"
                  className="dd-quality"
                />
              </div>

              <div className="pls-option-row">
                <button
                  type="button"
                  className="pls-toggle"
                  role="checkbox"
                  aria-checked={makePlaylist}
                  onClick={() => setMakePlaylist((value) => !value)}
                >
                  <span className={`pls-check ${makePlaylist ? "is-on" : ""}`} aria-hidden="true">
                    {makePlaylist ? <CheckIcon size={12} /> : null}
                  </span>
                  Create a playlist in Frequency
                </button>
                <input
                  className="pls-name"
                  value={name}
                  disabled={!makePlaylist}
                  onChange={(event) => setName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") save();
                  }}
                  placeholder="Playlist name"
                  aria-label="Playlist name"
                  spellCheck={false}
                />
              </div>

              {makePlaylist && existing ? (
                <div className="pls-option-row pls-existing">
                  <button
                    type="button"
                    className="pls-toggle"
                    role="checkbox"
                    aria-checked={addToExisting}
                    onClick={() => setAddToExisting((value) => !value)}
                  >
                    <span className={`pls-check ${addToExisting ? "is-on" : ""}`} aria-hidden="true">
                      {addToExisting ? <CheckIcon size={12} /> : null}
                    </span>
                    Add to existing playlist “{existing.name}” ({existing.paths.length}{" "}
                    {existing.paths.length === 1 ? "track" : "tracks"})
                  </button>
                  {!addToExisting ? <span className="pls-hint">A second playlist with this name is created.</span> : null}
                </div>
              ) : null}
            </div>

            <footer className="pls-foot">
              <span className="pls-hint">
                Saves in the background, two at a time, in the original order.
              </span>
              <button type="button" className="btn btn-quiet btn-sm" onClick={onClose}>
                Cancel
              </button>
              {onStream ? (
                <button type="button" className="btn btn-ghost btn-sm" disabled={!canStream} onClick={stream}>
                  Stream {chosen.length === available.length ? "all" : chosen.length}
                </button>
              ) : null}
              <button type="button" className="btn btn-accent btn-sm" disabled={!canSave} onClick={save}>
                {actionLabel}
              </button>
            </footer>
          </>
        ) : null}
      </div>
    </div>
  );
}
