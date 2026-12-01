import { useEffect, useState } from "react";
import type { Mode, Playlist, Track } from "../types";
import { formatAdded, formatBytes, formatDuration, formatLabel } from "../lib/format";
import {
  AlertIcon,
  CheckIcon,
  CloseIcon,
  CloudIcon,
  FilmIcon,
  FolderIcon,
  MusicIcon,
  PlayFilled,
  PlusIcon,
  SwapIcon,
  TrashIcon,
} from "./Icons";
import { PlaylistMenu } from "./PlaylistMenu";
import { RedownloadMenu } from "./RedownloadMenu";
import { ProgressRing } from "./ProgressRing";

interface PlaylistProps {
  playlists?: Playlist[];
  onAddToPlaylist?: (track: Track, playlistId: string) => void;
  onCreatePlaylistWithTrack?: (track: Track, name: string) => void;
  onRemove?: (track: Track) => void;
  removeLabel?: string;
  onDelete?: (track: Track) => void;
  allTags?: string[];
  onToggleTag?: (track: Track, tag: string) => void;
  onRedownload?: (track: Track, mode: Mode, quality: string) => void;
}

interface CommonProps {
  tracks: Track[];
  activeKey: string | null;
  onPlay: (track: Track) => void;
  onReveal: (path: string) => void;
  onCancel: (track: Track) => void;
  /** Right-click on a row or card: the app's context menu. */
  onRowMenu?: (event: React.MouseEvent, track: Track) => void;
}

function Thumb({ track, className }: { track: Track; className: string }) {
  if (track.thumbnail) {
    return (
      <img
        className={className}
        src={track.thumbnail}
        onError={(event) => {
          const image = event.currentTarget;
          const id = track.url?.match(/(?:youtu\.be\/|[?&]v=)([\w-]{11})/)?.[1];
          const fallback = id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : "";
          if (fallback && image.src !== fallback) image.src = fallback;
        }}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
      />
    );
  }
  return (
    <span className={`${className} thumb-fallback`}>
      {track.mode === "mp3" ? <MusicIcon size={18} /> : <FilmIcon size={18} />}
    </span>
  );
}

function subLine(track: Track): string {
  if (track.status === "error") return track.error ?? "Download failed";
  if (track.status === "pending") {
    if (track.queued) return "Waiting in line…";
    if (track.percent === null) return track.title ? "Preparing…" : "Fetching link…";
    return `${Math.round(track.percent)}% of the download`;
  }
  if (track.status === "processing") {
    return track.mode === "mp3" ? "Converting to MP3…" : "Finishing up…";
  }
  if (track.stream) {
    if (!track.stream.available) return track.stream.note ?? "Can't be played right now";
    return `${track.channel ?? "Streaming"} · streams`;
  }
  return `${track.channel ?? (track.mode === "mp3" ? "Audio" : "Video")} · ${formatBytes(track.size)}`;
}

/** Type column: the cloud for streamed items, the file format otherwise. */
export function TypeBadge({ track }: { track: Track }) {
  if (track.stream) {
    return (
      <span className="type-badge type-stream" aria-label="Streams from a link">
        <CloudIcon size={12} />
      </span>
    );
  }
  return <span className={`type-badge type-${track.mode}`}>{formatLabel(track.path, track.mode)}</span>;
}

const isLive = (track: Track) => track.status === "pending" || track.status === "processing";

export function LibraryGrid({ tracks, activeKey, onPlay, onCancel, onRowMenu }: CommonProps) {
  return (
    <div className="card-grid">
      {tracks.map((track) => {
        const live = isLive(track);
        const failed = track.status === "error";
        return (
          <article
            key={track.key}
            className={`card ${activeKey === track.key ? "is-playing" : ""} ${live ? "is-pending" : ""} ${failed ? "is-failed" : ""} ${
              track.stream?.available === false ? "is-unavailable" : ""
            }`}
            onContextMenu={onRowMenu ? (event) => onRowMenu(event, track) : undefined}
          >
            <button
              type="button"
              className="card-art"
              onClick={() => onPlay(track)}
              disabled={live || failed}
              aria-label={live ? `${track.title} is downloading` : `Play ${track.title}`}
            >
              <Thumb track={track} className="card-img" />

              {live ? (
                <span className="card-progress">
                  <ProgressRing percent={track.status === "processing" ? 100 : track.percent} size={38} />
                </span>
              ) : null}

              {failed ? (
                <span className="card-failed">
                  <AlertIcon size={20} />
                </span>
              ) : null}

              {!live && !failed ? (
                <span className="card-play" aria-hidden="true">
                  <PlayFilled size={19} />
                </span>
              ) : null}

              {track.status === "ready" && track.duration ? (
                <span className="card-duration">{formatDuration(track.duration)}</span>
              ) : null}

              {track.stream ? (
                <span className="card-cloud" aria-label="Streams, not on this PC">
                  <CloudIcon size={13} />
                </span>
              ) : null}
            </button>

            <div className="card-body">
              <span className="card-title" title={track.title}>
                {track.title}
              </span>
              <span className={`card-sub ${failed ? "is-error" : ""}`}>{subLine(track)}</span>
            </div>

            {live ? (
              <button
                type="button"
                className="card-cancel"
                title="Cancel download"
                aria-label="Cancel download"
                onClick={() => onCancel(track)}
              >
                <CloseIcon size={14} />
              </button>
            ) : null}
          </article>
        );
      })}
    </div>
  );
}

export function LibraryTable({
  tracks,
  activeKey,
  onPlay,
  onReveal,
  onCancel,
  playlists,
  onAddToPlaylist,
  onCreatePlaylistWithTrack,
  onRemove,
  removeLabel = "Remove",
  onDelete,
  allTags,
  onToggleTag,
  onRedownload,
  onRowMenu,
  selectMode = false,
  onBulkConvertMp3,
  onExitSelect,
}: CommonProps & PlaylistProps & {
  /** Show checkboxes instead of row numbers (Shift/Ctrl held). */
  selectMode?: boolean;
  onBulkConvertMp3?: (tracks: Track[]) => void;
  /** Close selection mode and return the list to normal. */
  onExitSelect?: () => void;
}) {
  const [menuKey, setMenuKey] = useState<string | null>(null);
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [downloadKey, setDownloadKey] = useState<Track["key"] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const [anchor, setAnchor] = useState<string | null>(null);

  useEffect(() => {
    if (!selectMode) {
      setSelected(new Set());
      setAnchor(null);
    }
  }, [selectMode]);

  const toggle = (key: string) => {
    setAnchor(key);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  /** Shift: everything between the anchor and the clicked row. */
  const selectRange = (key: string) => {
    const from = tracks.findIndex((track) => track.key === (anchor ?? key));
    const to = tracks.findIndex((track) => track.key === key);
    if (from < 0 || to < 0) {
      toggle(key);
      return;
    }
    const [start, end] = from <= to ? [from, to] : [to, from];
    setSelected(
      new Set(
        tracks
          .slice(start, end + 1)
          .filter((track) => selectable(track))
          .map((track) => track.key),
      ),
    );
    if (!anchor) setAnchor(key);
  };

  const handleRowClick = (track: Track, event: React.MouseEvent) => {
    if (!selectMode) return false;
    if (event.shiftKey) selectRange(track.key);
    else toggle(track.key);
    return true;
  };

  // Only rows that actually carry a file can be selected; pending or failed rows
  // have no checkbox and must never inflate the count.
  const selectable = (track: Track) =>
    Boolean(track.path) && !track.stream && !isLive(track) && track.status !== "error";

  const chosen = tracks.filter((track) => selectable(track) && selected.has(track.key));

  return (
    <div className="table">
      <div className="table-head">
        <span className="col-index">
          {selectMode && chosen.length > 0 ? (
            <input
              type="checkbox"
              aria-label="Select all"
              checked={chosen.length > 0 && chosen.length === tracks.filter(selectable).length}
              onChange={() => {
                const all = tracks.filter(selectable);
                setSelected(
                  chosen.length === all.length ? new Set() : new Set(all.map((track) => track.key)),
                );
              }}
            />
          ) : (
            "#"
          )}
        </span>
        <span className="col-title">Title</span>
        <span className="col-type">Type</span>
        <span className="col-size">Size</span>
        <span className="col-added">Added</span>
        <span className="col-time">Time</span>
        <span className="col-actions" />
      </div>

      {selectMode && chosen.length > 0 ? (
        <div className="bulk-bar">
          <span className="bulk-count">
            {chosen.length} selected
          </span>
          {onBulkConvertMp3 ? (
            <button
              type="button"
              className="btn btn-accent btn-sm"
              onClick={() => {
                onBulkConvertMp3(chosen);
                setSelected(new Set());
                onExitSelect?.();
              }}
            >
              Convert to MP3
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={() => setSelected(new Set())}
          >
            Clear
          </button>
          {onExitSelect ? (
            <button
              type="button"
              className="icon-btn"
              aria-label="Exit selection"
              onClick={() => {
                setSelected(new Set());
                onExitSelect();
              }}
            >
              <CloseIcon size={15} />
            </button>
          ) : null}
        </div>
      ) : null}

      {tracks.map((track) => {
        const live = isLive(track);
        const failed = track.status === "error";
        const streamed = Boolean(track.stream);
        const unavailable = track.stream?.available === false;
        const index = tracks.indexOf(track) + 1;
        return (
          <div
            key={track.key}
            className={`row ${activeKey === track.key ? "is-playing" : ""} ${live ? "is-pending" : ""} ${
              selected.has(track.key) ? "is-selected" : ""
            } ${unavailable ? "is-unavailable" : ""}`}
            onMouseDown={(event) => {
              if (selectMode && event.shiftKey) event.preventDefault();
            }}
            onClick={(event) => {
              if (handleRowClick(track, event)) return;
              if (!live && !failed) onPlay(track);
            }}
            role="button"
            tabIndex={0}
            onContextMenu={onRowMenu ? (event) => onRowMenu(event, track) : undefined}
            onKeyDown={(event) => {
              if ((event.key === "Enter" || event.key === " ") && !live && !failed) {
                event.preventDefault();
                onPlay(track);
              }
            }}
          >
            <span className="col-index">
              {selectMode ? (
                <input
                  type="checkbox"
                  aria-label={`Select ${track.title}`}
                  checked={selected.has(track.key)}
                  readOnly
                  onClick={(event) => {
                    // The browser fires change before click, so one handler only:
                    // Shift extends from the anchor, anything else toggles.
                    event.stopPropagation();
                    event.preventDefault();
                    if (event.shiftKey) selectRange(track.key);
                    else toggle(track.key);
                  }}
                />
              ) : live ? (
                <ProgressRing percent={track.status === "processing" ? 100 : track.percent} size={22} stroke={2.5} />
              ) : failed ? (
                <span className="row-index is-error">
                  <AlertIcon size={14} />
                </span>
              ) : (
                <>
                  <span className="row-index">{index}</span>
                  <span className="row-play" aria-hidden="true">
                    <PlayFilled size={14} />
                  </span>
                </>
              )}
            </span>

            <span className="col-title">
              <Thumb track={track} className="row-thumb" />
              <span className="row-text">
                <span className="row-name">{track.title}</span>
                <span className={`row-sub ${failed ? "is-error" : ""}`}>
                  {failed
                    ? track.error ?? "Download failed"
                    : unavailable
                      ? (track.stream?.note ?? "Can't be played right now")
                      : (track.channel ?? "—")}
                  {(track.tags ?? []).slice(0, 4).map((tag) => (
                    <span key={tag} className="tag-pill">
                      {tag}
                    </span>
                  ))}
                </span>
              </span>
            </span>

            <span className="col-type">
              <TypeBadge track={track} />
            </span>

            <span className="col-size">
              {live
                ? track.percent !== null
                  ? `${Math.round(track.percent)}%`
                  : "…"
                : streamed
                  ? "—"
                  : formatBytes(track.size)}
            </span>

            <span className="col-added">
              {track.addedAt ? formatAdded(track.addedAt) : live ? "Downloading" : "—"}
            </span>

            <span className="col-time">{track.duration ? formatDuration(track.duration) : "—"}</span>

            <span className="col-actions">
              {confirmKey === track.key ? (
                <>
                  <button
                    type="button"
                    className="icon-btn is-danger"
                    aria-label="Confirm removal"
                    onClick={(event) => {
                      event.stopPropagation();
                      onDelete?.(track);
                      setConfirmKey(null);
                    }}
                  >
                    <CheckIcon size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Keep it"
                    onClick={(event) => {
                      event.stopPropagation();
                      setConfirmKey(null);
                    }}
                  >
                    <CloseIcon size={15} />
                  </button>
                </>
              ) : live ? (
                <button
                  type="button"
                  className="icon-btn"
                  title="Cancel download"
                  aria-label="Cancel download"
                  onClick={(event) => {
                    event.stopPropagation();
                    onCancel(track);
                  }}
                >
                  <CloseIcon size={15} />
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="icon-btn"
                    title="Add to playlist"
                    aria-label="Add to playlist"
                    onClick={(event) => {
                      event.stopPropagation();
                      setMenuKey((current) => (current === track.key ? null : track.key));
                    }}
                  >
                    <PlusIcon size={15} />
                  </button>
                  {streamed ? null : (
                    <button
                      type="button"
                      className="icon-btn"
                      title="Show in folder"
                      aria-label="Show in folder"
                      onClick={(event) => {
                        event.stopPropagation();
                        if (track.path) onReveal(track.path);
                      }}
                    >
                      <FolderIcon size={15} />
                    </button>
                  )}
                  {onRedownload && !streamed ? (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label="Download again in another format"
                      onClick={(event) => {
                        event.stopPropagation();
                        setDownloadKey((current) => (current === track.key ? null : track.key));
                      }}
                    >
                      <SwapIcon size={15} />
                    </button>
                  ) : null}
                  {onDelete ? (
                    <button
                      type="button"
                      className="icon-btn is-danger"
                      aria-label={streamed ? "Remove from streaming" : "Remove from library"}
                      onClick={(event) => {
                        event.stopPropagation();
                        setConfirmKey(track.key);
                      }}
                    >
                      <TrashIcon size={15} />
                    </button>
                  ) : null}
                  {onRemove ? (
                    <button
                      type="button"
                      className="icon-btn"
                      title={removeLabel}
                      aria-label={removeLabel}
                      onClick={(event) => {
                        event.stopPropagation();
                        onRemove(track);
                      }}
                    >
                      <CloseIcon size={15} />
                    </button>
                  ) : null}
                </>
              )}

              {downloadKey === track.key && onRedownload ? (
                <RedownloadMenu
                  track={track}
                  onPick={(mode, quality) => {
                    onRedownload(track, mode, quality);
                    setDownloadKey(null);
                  }}
                  onClose={() => setDownloadKey(null)}
                />
              ) : null}

              {menuKey === track.key && track.path ? (
                <PlaylistMenu
                  playlists={playlists ?? []}
                  containsPath={(playlist) => playlist.paths.includes(track.path ?? "")}
                  onAdd={(playlistId) => {
                    onAddToPlaylist?.(track, playlistId);
                    setMenuKey(null);
                  }}
                  onCreate={(name) => {
                    onCreatePlaylistWithTrack?.(track, name);
                    setMenuKey(null);
                  }}
                  onClose={() => setMenuKey(null)}
                  allTags={allTags}
                  trackTags={track.tags ?? []}
                  onToggleTag={
                    onToggleTag ? (tag) => onToggleTag(track, tag) : undefined
                  }
                />
              ) : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}