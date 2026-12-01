import { useState } from "react";
import type { LibraryFilter, LibraryItem, Playlist, Track } from "../types";
import { formatBytes, formatLabel } from "../lib/format";
import {
  CloudIcon,
  DownloadIcon,
  FilmIcon,
  FolderIcon,
  HomeIcon,
  MusicIcon,
  PlusIcon,
} from "./Icons";
import { PlaylistArt } from "./PlaylistArt";
import { ProgressRing } from "./ProgressRing";

interface Props {
  tracks: Track[];
  filter: LibraryFilter;
  onFilter: (filter: LibraryFilter) => void;
  activeKey: string | null;
  onPlay: (track: Track) => void;
  onDownload: () => void;
  onHome: () => void;
  homeActive: boolean;
  onReveal: (path: string) => void;
  onCancel: (track: Track) => void;
  engineOk: boolean;
  engineVersion: string | null;
  ffmpegOk: boolean;
  downloadDir: string;
  activeDownloads: number;
  libraryCount: number;
  librarySize: number;
  videoCount: number;
  audioCount: number;
  missingCount: number;
  onRedownloadMissing: () => void;
  playlists: Playlist[];
  playlistArt: (playlist: Playlist) => LibraryItem[];
  activePlaylistId: string | null;
  onOpenPlaylist: (id: string) => void;
  onCreatePlaylist: (name: string) => void;
  /** Right-click on a library row / a playlist: the app's context menu. */
  onTrackMenu?: (event: React.MouseEvent, track: Track) => void;
  onPlaylistMenu?: (event: React.MouseEvent, playlist: Playlist) => void;
  /** Items a link-player add-on streams; set only while one runs (adds the chip). */
  streamCount?: number | null;
}

const FILTERS: { value: LibraryFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "video", label: "Video" },
  { value: "audio", label: "Audio" },
  { value: "streaming", label: "Streaming" },
];

export function Sidebar({
  tracks,
  filter,
  onFilter,
  activeKey,
  onPlay,
  onDownload,
  onHome,
  homeActive,
  onReveal,
  onCancel,
  engineOk,
  engineVersion,
  ffmpegOk,
  downloadDir,
  activeDownloads,
  libraryCount,
  librarySize,
  videoCount,
  audioCount,
  missingCount,
  onRedownloadMissing,
  playlists,
  playlistArt,
  activePlaylistId,
  onOpenPlaylist,
  onCreatePlaylist,
  onTrackMenu,
  onPlaylistMenu,
  streamCount = null,
}: Props) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");

  const submitPlaylist = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    onCreatePlaylist(trimmed);
    setName("");
    setCreating(false);
  };
  return (
    <aside className="sidebar">
      <nav className="side-nav">
        <button
          type="button"
          className={`nav-item ${homeActive ? "is-active" : ""}`}
          onClick={onHome}
          title="What's playing, or your library"
        >
          <HomeIcon size={20} />
          <span>Home</span>
        </button>
        <button type="button" className="nav-item nav-item-accent" onClick={onDownload}>
          <DownloadIcon size={19} />
          <span>{activeDownloads > 0 ? `Downloading ${activeDownloads}` : "Download"}</span>
          <span className="nav-trailing">
            <PlusIcon size={15} />
          </span>
        </button>
      </nav>

      <section className="side-library">
        <header className="side-head">
          <div className="side-head-text">
            <h2 className="side-head-title">Your library</h2>
            <span className="side-head-sub">
              {libraryCount} {libraryCount === 1 ? "item" : "items"}
              {librarySize > 0 ? ` · ${formatBytes(librarySize)}` : ""}
            </span>
          </div>

        </header>

        <div className="filters">
          {FILTERS.filter((entry) => entry.value !== "streaming" || streamCount !== null).map((entry) => (
            <button
              key={entry.value}
              type="button"
              className={`filter ${filter === entry.value ? "is-on" : ""}`}
              onClick={() => onFilter(entry.value)}
            >
              {entry.value === "streaming" ? <CloudIcon size={12} /> : null}
              {entry.label}
              <span className="filter-count">
                {entry.value === "all"
                  ? libraryCount
                  : entry.value === "video"
                    ? videoCount
                    : entry.value === "audio"
                      ? audioCount
                      : streamCount}
              </span>
            </button>
          ))}
        </div>

        {tracks.length === 0 ? (
          <p className="side-empty">
            Nothing saved yet.
            <button type="button" className="link-inline" onClick={onDownload}>
              Paste a link up top
            </button>
          </p>
        ) : (
          <ul className="side-list">
            {tracks.map((track) => {
              const live = track.status === "pending" || track.status === "processing";
              const failed = track.status === "error";
              const unavailable = track.stream?.available === false;
              return (
                <li
                  key={track.key}
                  onContextMenu={onTrackMenu ? (event) => onTrackMenu(event, track) : undefined}
                >
                  <button
                    type="button"
                    className={`side-item ${activeKey === track.key ? "is-playing" : ""} ${
                      unavailable ? "is-unavailable" : ""
                    }`}
                    onClick={() => onPlay(track)}
                    disabled={live || failed}
                    title={track.title}
                  >
                    <span className="side-thumb">
                      {track.thumbnail ? (
                        <img
                          src={track.thumbnail}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                        />
                      ) : (
                        <span className="side-thumb-fallback">
                          {track.mode === "mp3" ? <MusicIcon size={16} /> : <FilmIcon size={16} />}
                        </span>
                      )}
                      {live ? (
                        <span className="side-ring">
                          <ProgressRing
                            percent={track.status === "processing" ? 100 : track.percent}
                            size={18}
                            stroke={2.4}
                          />
                        </span>
                      ) : track.stream ? (
                        <span className="side-badge side-badge-stream" aria-label="Streams, not on this PC">
                          <CloudIcon size={10} />
                        </span>
                      ) : (
                        <span className={`side-badge side-badge-${track.mode}`}>
                          {formatLabel(track.path, track.mode)}
                        </span>
                      )}
                    </span>
                    <span className="side-meta">
                      <span className="side-title">{track.title}</span>
                      <span className={`side-sub ${failed ? "is-error" : ""}`}>
                        {failed
                          ? (track.error ?? "Failed")
                          : unavailable
                            ? (track.stream?.note ?? "Can't be played right now")
                            : live
                            ? track.queued
                              ? "Waiting in line…"
                              : track.percent !== null
                              ? `${Math.round(track.percent)}% · downloading`
                              : "Preparing…"
                            : (track.channel ?? (track.stream ? "Streams" : track.mode === "mp3" ? "Audio" : "Video")) +
                              (track.size ? ` · ${formatBytes(track.size)}` : "")}
                      </span>
                    </span>
                  </button>

                  {live ? (
                    <span
                      role="button"
                      tabIndex={0}
                      className="side-cancel"
                      aria-label={`Cancel ${track.title}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        onCancel(track);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          event.stopPropagation();
                          onCancel(track);
                        }
                      }}
                    >
                      ×
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="side-playlists">
        <header className="side-head">
          <h2 className="side-head-title">Playlists</h2>
          <button
            type="button"
            className="icon-btn"
            title="New playlist"
            aria-label="New playlist"
            onClick={() => setCreating((open) => !open)}
          >
            <PlusIcon size={17} />
          </button>
        </header>

        {creating ? (
          <div className="side-new">
            <input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") submitPlaylist();
                if (event.key === "Escape") {
                  setName("");
                  setCreating(false);
                }
              }}
              placeholder="Playlist name"
              aria-label="New playlist name"
            />
          </div>
        ) : null}

        <ul className="side-list">
          {playlists.map((playlist) => (
            <li
              key={playlist.id}
              onContextMenu={onPlaylistMenu ? (event) => onPlaylistMenu(event, playlist) : undefined}
            >
              <button
                type="button"
                className={`side-item ${activePlaylistId === playlist.id ? "is-playing" : ""}`}
                onClick={() => onOpenPlaylist(playlist.id)}
                title={playlist.name}
              >
                <PlaylistArt items={playlistArt(playlist)} size={44} />
                <span className="side-meta">
                  <span className="side-title">{playlist.name}</span>
                  <span className="side-sub">
                    {playlist.paths.length} {playlist.paths.length === 1 ? "track" : "tracks"}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>

      {missingCount > 0 ? (
        <div className="side-notice">
          <span className="side-notice-head">
            <DownloadIcon size={14} />
            {missingCount} {missingCount === 1 ? "track" : "tracks"} missing
          </span>
          <p className="side-notice-text">
            Not on disk anymore. Re-download {missingCount === 1 ? "it" : "them"} from the saved
            link{missingCount === 1 ? "" : "s"}?
          </p>
          <button type="button" className="btn btn-accent btn-sm" onClick={onRedownloadMissing}>
            Re-download
          </button>
        </div>
      ) : null}

      <footer className="side-foot">
        <div className="side-foot-row">
          <button
            type="button"
            className="engine-chip"
            onClick={() => onReveal(downloadDir)}
            title={downloadDir}
          >
            <span className={`dot ${engineOk ? "dot-ok" : "dot-warn"}`} />
            <span className="engine-chip-text">
              {engineOk ? `yt-dlp ${engineVersion ?? ""}`.trim() : "engine missing"}
              <span className={ffmpegOk ? "engine-chunk" : "engine-chunk is-off"}>
                {ffmpegOk ? "ffmpeg" : "no ffmpeg"}
              </span>
            </span>
            <FolderIcon size={15} />
          </button>
        </div>
      </footer>
    </aside>
  );
}
