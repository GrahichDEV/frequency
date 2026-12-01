import { useEffect, useState } from "react";
import type { LibraryItem, Playlist, Track } from "../types";
import { formatBytes } from "../lib/format";
import { LibraryTable } from "./Library";
import { PlaylistArt } from "./PlaylistArt";
import {
  ChevronLeftIcon,
  PencilIcon,
  PlayFilled,
  PlusIcon,
  TrashIcon,
} from "./Icons";

interface Props {
  playlist: Playlist;
  tracks: Track[];
  artItems: LibraryItem[];
  playlists: Playlist[];
  activeKey: string | null;
  onBack: () => void;
  onPlay: (track: Track) => void;
  onReveal: (path: string) => void;
  onCancel: (track: Track) => void;
  onRemove: (track: Track) => void;
  onRename: (name: string) => void;
  onDelete: () => void;
  onAddToPlaylist: (track: Track, playlistId: string) => void;
  onCreatePlaylistWithTrack: (track: Track, name: string) => void;
  onRowMenu?: (event: React.MouseEvent, track: Track) => void;
  /** Set (non-zero, changing) to start renaming, e.g. from the sidebar's context menu. */
  renameRequest?: number;
}

export function PlaylistView({
  playlist,
  tracks,
  artItems,
  playlists,
  activeKey,
  onBack,
  onPlay,
  onReveal,
  onCancel,
  onRemove,
  onRename,
  onDelete,
  onAddToPlaylist,
  onCreatePlaylistWithTrack,
  onRowMenu,
  renameRequest = 0,
}: Props) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(playlist.name);

  useEffect(() => {
    if (!renameRequest) return;
    setName(playlist.name);
    setEditing(true);
    // Only a new request starts editing, not a rename of the playlist itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renameRequest]);

  const totalSize = tracks.reduce((sum, track) => sum + (track.size ?? 0), 0);
  // Streamed entries whose add-on is off (or that went away) can't start the list.
  const firstPlayable = tracks.find((track) => !track.missing && track.stream?.available !== false);

  const commitName = () => {
    const trimmed = name.trim();
    setEditing(false);
    if (trimmed && trimmed !== playlist.name) onRename(trimmed);
    else setName(playlist.name);
  };

  return (
    <div className="pl-view">
      <header className="pl-head">
        <button type="button" className="icon-btn np-back" onClick={onBack} aria-label="Back">
          <ChevronLeftIcon size={20} />
        </button>

        <PlaylistArt items={artItems} size={168} className="pl-head-art" />

        <div className="pl-head-text">
          <span className="pl-kicker">Playlist</span>
          {editing ? (
            <input
              className="pl-name-input"
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              onBlur={commitName}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitName();
                if (event.key === "Escape") {
                  setName(playlist.name);
                  setEditing(false);
                }
              }}
              aria-label="Playlist name"
            />
          ) : (
            <h1 className="pl-name" onDoubleClick={() => setEditing(true)} title="Double-click to rename">
              {playlist.name}
            </h1>
          )}
          <p className="pl-meta">
            {tracks.length} {tracks.length === 1 ? "track" : "tracks"}
            {totalSize > 0 ? ` · ${formatBytes(totalSize)}` : ""}
          </p>
        </div>

        <div className="pl-head-actions">
          <button
            type="button"
            className="btn btn-accent"
            disabled={!firstPlayable}
            onClick={() => firstPlayable && onPlay(firstPlayable)}
          >
            <PlayFilled size={16} />
            Play
          </button>
          <button
            type="button"
            className="icon-btn"
            title="Rename playlist"
            aria-label="Rename playlist"
            onClick={() => setEditing(true)}
          >
            <PencilIcon size={17} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="Delete playlist"
            aria-label="Delete playlist"
            onClick={onDelete}
          >
            <TrashIcon size={17} />
          </button>
        </div>
      </header>

      {tracks.length === 0 ? (
        <p className="pl-empty">
          <PlusIcon size={14} /> No tracks yet — press the plus on any track to add it here.
        </p>
      ) : (
        <LibraryTable
          tracks={tracks}
          activeKey={activeKey}
          onPlay={onPlay}
          onReveal={onReveal}
          onCancel={onCancel}
          onRemove={onRemove}
          removeLabel="Remove from playlist"
          playlists={playlists}
          onAddToPlaylist={onAddToPlaylist}
          onCreatePlaylistWithTrack={onCreatePlaylistWithTrack}
          onRowMenu={onRowMenu}
        />
      )}
    </div>
  );
}
