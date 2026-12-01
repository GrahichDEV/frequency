import { useEffect, useRef, useState, type Ref } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Mode } from "../types";
import { Dropdown } from "./Dropdown";
import { CloseIcon, CloudIcon, DownloadIcon, GearIcon, PlayFilled, SearchIcon, SidebarIcon } from "./Icons";
import { ArtistAvatar } from "./ArtistAvatar";

const appWindow = getCurrentWindow();

export const MP4_QUALITIES = [
  { value: "1080", label: "1080p" },
  { value: "720", label: "720p" },
  { value: "480", label: "480p" },
  { value: "360", label: "360p" },
  { value: "2160", label: "4K" },
  { value: "best", label: "Best" },
];

export const MP3_QUALITIES = [
  { value: "320", label: "320 kbps" },
  { value: "192", label: "192 kbps" },
  { value: "128", label: "128 kbps" },
];

function MinimizeGlyph() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M0 5h10" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

function MaximizeGlyph() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

function RestoreGlyph() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M2.5 2.5V0.5h7v7h-2" fill="none" stroke="currentColor" strokeWidth="1" />
      <rect x="0.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

function CloseGlyph() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M0 0l10 10M10 0L0 10" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

interface Props {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  query: string;
  onQuery: (value: string) => void;
  urlLike: boolean;
  artistHits: { name: string; count: number; avatar: string | null }[];
  onPickArtist: (name: string) => void;
  onSettings: () => void;
  onDownloadUrl: (url: string) => void;
  mode: Mode;
  onMode: (mode: Mode) => void;
  quality: string;
  onQuality: (quality: string) => void;
  ffmpegAvailable: boolean;
  inputRef: Ref<HTMLInputElement>;
  /** The pasted link is a whole playlist: Enter opens the "Save playlist" panel. */
  playlistLink?: boolean;
  /** The link (or the one just saved) belongs to a playlist: offer to save all of it. */
  playlistHint?: { count: number | null } | null;
  onSaveAll?: () => void;
  onDismissHint?: () => void;
  /**
   * Set while an add-on can play links: the Stream | Save toggle (what Enter does
   * with a pasted link) and, for Stream, the add-on's own quality choice.
   */
  linkMode?: {
    value: "stream" | "save";
    onChange: (value: "stream" | "save") => void;
    quality: { value: string; options: { value: string; label: string }[]; set: (value: string) => void } | null;
  } | null;
}

/** Frameless title bar: drag strip, centred search, download options and window controls. */
export function TitleBar({
  sidebarOpen,
  onToggleSidebar,
  query,
  onQuery,
  urlLike,
  artistHits,
  onPickArtist,
  onSettings,
  onDownloadUrl,
  mode,
  onMode,
  quality,
  onQuality,
  ffmpegAvailable,
  inputRef,
  playlistLink = false,
  playlistHint = null,
  onSaveAll,
  onDismissHint,
  linkMode = null,
}: Props) {
  const [maximized, setMaximized] = useState(false);
  const [focused, setFocused] = useState(false);
  const [activeArtist, setActiveArtist] = useState(-1);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const options = mode === "mp4" ? MP4_QUALITIES : MP3_QUALITIES;
  // Stream on: links play as audio, so only MP3 shows and the add-on's quality applies.
  const streaming = linkMode?.value === "stream";

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;

    const sync = () => {
      appWindow
        .isMaximized()
        .then((value) => {
          if (alive) setMaximized(value);
        })
        .catch(() => undefined);
    };

    sync();
    appWindow
      .onResized(sync)
      .then((off) => {
        if (alive) unlisten = off;
        else off();
      })
      .catch(() => undefined);

    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  const submit = () => {
    if (urlLike) onDownloadUrl(query.trim());
  };

  useEffect(() => {
    setActiveArtist(-1);
  }, [query, artistHits.length]);

  useEffect(() => {
    menuRef.current
      ?.querySelector(".search-menu-item.is-active")
      ?.scrollIntoView({ block: "nearest" });
  }, [activeArtist]);

  const rowCount = artistHits.length;

  const pickArtist = (index: number) => {
    if (index < artistHits.length) {
      const hit = artistHits[index];
      if (!hit) return;
      onPickArtist(hit.name);
    }
    setActiveArtist(-1);
    setFocused(false);
  };

  return (
    <header className="titlebar" data-tauri-drag-region="deep">
      <div className="titlebar-left">
        <button
          type="button"
          className={`icon-btn titlebar-toggle ${sidebarOpen ? "" : "is-off"}`}
          title={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
          aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
          aria-pressed={sidebarOpen}
          onClick={onToggleSidebar}
        >
          <SidebarIcon size={18} />
        </button>


        <button type="button" className="icon-btn" onClick={onSettings} aria-label="Settings">
          <GearIcon size={17} />
        </button>
      </div>

      <div className={`titlebar-search ${urlLike ? "is-url" : ""}`}>
        <SearchIcon size={15} />
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(event) => {
            const open = !urlLike && rowCount > 0;
            if (open && event.key === "ArrowDown") {
              event.preventDefault();
              setActiveArtist((current) => (current + 1) % rowCount);
              return;
            }
            if (open && event.key === "ArrowUp") {
              event.preventDefault();
              setActiveArtist((current) => (current <= 0 ? rowCount - 1 : current - 1));
              return;
            }
            if (event.key === "Enter") {
              if (open && activeArtist >= 0) {
                event.preventDefault();
                pickArtist(activeArtist);
                return;
              }
              submit();
              return;
            }
            if (event.key === "Escape") {
              if (open && activeArtist >= 0) {
                setActiveArtist(-1);
                return;
              }
              if (open) {
                setFocused(false);
                return;
              }
              onQuery("");
            }
          }}
          placeholder={
            urlLike
              ? streaming && !playlistLink
                ? "Press Enter to stream this link"
                : "Press Enter to download this link"
              : "Search your library, or paste a link"
          }
          spellCheck={false}
          autoComplete="off"
          aria-label="Search or download link"
        />
        {urlLike ? (
          <button
            type="button"
            className="titlebar-go"
            title={playlistLink ? "Choose what to save from this playlist" : "Download this link"}
            aria-label={
              playlistLink
                ? "Choose what to save from this playlist"
                : streaming
                  ? "Stream this link"
                  : "Download this link"
            }
            onClick={submit}
          >
            {streaming && !playlistLink ? <PlayFilled size={12} /> : <DownloadIcon size={13} />}
          </button>
        ) : query ? (
          <button
            type="button"
            className="search-clear"
            onClick={() => onQuery("")}
            aria-label="Clear search"
          >
            <CloseIcon size={12} />
          </button>
        ) : null}

        {playlistHint && onSaveAll ? (
          <div className="pl-hint" role="group" aria-label="Part of a playlist">
            <span className="pl-hint-text">Part of a playlist</span>
            <button
              type="button"
              className="pl-hint-go"
              onMouseDown={(event) => event.preventDefault()}
              onClick={onSaveAll}
            >
              Save all{playlistHint.count !== null ? ` (${playlistHint.count})` : ""}
            </button>
            {onDismissHint ? (
              <button
                type="button"
                className="pl-hint-close"
                aria-label="Dismiss"
                onMouseDown={(event) => event.preventDefault()}
                onClick={onDismissHint}
              >
                <CloseIcon size={10} />
              </button>
            ) : null}
          </div>
        ) : null}

        {focused && !urlLike && artistHits.length > 0 ? (
          <div className="search-menu" ref={menuRef}>
            {artistHits.length > 0 ? <p className="search-menu-title">Artists</p> : null}
            {artistHits.map((hit, index) => (
              <button
                key={hit.name}
                type="button"
                className={`search-menu-item ${activeArtist === index ? "is-active" : ""}`}
                onMouseEnter={() => setActiveArtist(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  onPickArtist(hit.name);
                  setFocused(false);
                }}
              >
                <ArtistAvatar name={hit.name} avatar={hit.avatar} size={26} />
                <span className="search-menu-name">{hit.name}</span>
                <span className="search-menu-count">{hit.count}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="titlebar-right">
        <div className="titlebar-options">
          {linkMode ? (
            <div className="titlebar-seg link-seg" role="group" aria-label="Pasted links">
              <button
                type="button"
                className={linkMode.value === "stream" ? "is-on" : ""}
                aria-pressed={linkMode.value === "stream"}
                aria-label="Stream: add links to your library without saving them"
                data-tip="Stream — add to your library without saving"
                onClick={() => linkMode.onChange("stream")}
              >
                <CloudIcon size={15} />
              </button>
              <button
                type="button"
                className={linkMode.value === "save" ? "is-on" : ""}
                aria-pressed={linkMode.value === "save"}
                aria-label="Save links to this PC"
                data-tip="Save to this PC"
                onClick={() => linkMode.onChange("save")}
              >
                <DownloadIcon size={14} />
              </button>
            </div>
          ) : null}
          {streaming ? (
            <div className="titlebar-seg">
              <button type="button" className="is-on" aria-label="Streaming is audio only" data-tip="Streaming is audio only">
                MP3
              </button>
            </div>
          ) : (
            <div className="titlebar-seg">
              <button
                type="button"
                className={mode === "mp4" ? "is-on" : ""}
                onClick={() => onMode("mp4")}
                title="Download as MP4"
              >
                MP4
              </button>
              <button
                type="button"
                className={mode === "mp3" ? "is-on" : ""}
                onClick={() => onMode("mp3")}
                disabled={!ffmpegAvailable}
                title={ffmpegAvailable ? "Download as MP3" : "ffmpeg is required for MP3"}
              >
                MP3
              </button>
            </div>
          )}
          {streaming && linkMode?.quality ? (
            <Dropdown
              value={linkMode.quality.value}
              options={linkMode.quality.options}
              onChange={linkMode.quality.set}
              ariaLabel="Streaming quality"
              align="end"
              className="dd-quality"
            />
          ) : streaming ? null : (
            <Dropdown
              value={quality}
              options={options}
              onChange={onQuality}
              ariaLabel="Download quality"
              align="end"
              className="dd-quality"
            />
          )}
        </div>

        <div className="win-controls">
          <button
            type="button"
            className="win-btn"
            title="Minimize"
            aria-label="Minimize"
            onClick={() => void appWindow.minimize()}
          >
            <MinimizeGlyph />
          </button>
          <button
            type="button"
            className="win-btn"
            title={maximized ? "Restore" : "Maximize"}
            aria-label={maximized ? "Restore" : "Maximize"}
            onClick={() => void appWindow.toggleMaximize()}
          >
            {maximized ? <RestoreGlyph /> : <MaximizeGlyph />}
          </button>
          <button
            type="button"
            className="win-btn win-btn-close"
            title="Close"
            aria-label="Close"
            onClick={() => void appWindow.close()}
          >
            <CloseGlyph />
          </button>
        </div>
      </div>
    </header>
  );
}