import { useEffect, useRef, useState } from "react";
import type { Playlist } from "../types";
import { CheckIcon, PlusIcon } from "./Icons";

interface Props {
  playlists: Playlist[];
  containsPath: (playlist: Playlist) => boolean;
  onAdd: (playlistId: string) => void;
  onCreate: (name: string) => void;
  onClose: () => void;
  /** Tags are optional: the popover only shows them where they are wired up. */
  allTags?: string[];
  trackTags?: string[];
  onToggleTag?: (tag: string) => void;
}

/** Small popover listing playlists, with inline "new playlist" entry. */
export function PlaylistMenu({
  playlists,
  containsPath,
  onAdd,
  onCreate,
  onClose,
  allTags = [],
  trackTags = [],
  onToggleTag,
}: Props) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [creating, setCreating] = useState(playlists.length === 0);
  const [name, setName] = useState("");
  const [creatingTag, setCreatingTag] = useState(false);
  const [tagName, setTagName] = useState("");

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

  const submit = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    onCreate(trimmed);
  };

  const submitTag = () => {
    const trimmed = tagName.trim().toLowerCase();
    if (!trimmed || !onToggleTag) return;
    onToggleTag(trimmed);
    setTagName("");
    setCreatingTag(false);
  };

  return (
    <div className="pl-menu" ref={wrapperRef} onClick={(event) => event.stopPropagation()}>
      <p className="pl-menu-title">Add to playlist</p>

      <div className="pl-menu-list">
        {playlists.map((playlist) => {
          const already = containsPath(playlist);
          return (
            <button
              key={playlist.id}
              type="button"
              className="pl-menu-item"
              onClick={() => onAdd(playlist.id)}
            >
              <span>{playlist.name}</span>
              {already ? <CheckIcon size={13} className="dd-check" /> : null}
            </button>
          );
        })}
      </div>

      {creating ? (
        <div className="pl-menu-new">
          <input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") submit();
              if (event.key === "Escape") {
                event.stopPropagation();
                onClose();
              }
            }}
            placeholder="Playlist name"
            aria-label="New playlist name"
          />
          <button type="button" className="pl-menu-add" onClick={submit} aria-label="Create playlist">
            <PlusIcon size={14} />
          </button>
        </div>
      ) : (
        <button type="button" className="pl-menu-new-btn" onClick={() => setCreating(true)}>
          <PlusIcon size={14} />
          New playlist
        </button>
      )}

      {onToggleTag ? (
        <>
          <p className="pl-menu-title pl-menu-title-tags">Tags</p>
          <div className="pl-menu-list">
            {allTags.map((tag) => (
              <button
                key={tag}
                type="button"
                className="pl-menu-item"
                onClick={() => onToggleTag(tag)}
              >
                <span>{tag}</span>
                {trackTags.includes(tag) ? <CheckIcon size={13} className="dd-check" /> : null}
              </button>
            ))}
          </div>

          {creatingTag ? (
            <div className="pl-menu-new">
              <input
                autoFocus
                value={tagName}
                onChange={(event) => setTagName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") submitTag();
                  if (event.key === "Escape") {
                    event.stopPropagation();
                    setCreatingTag(false);
                  }
                }}
                placeholder="Tag name"
                aria-label="New tag"
              />
              <button type="button" className="pl-menu-add" onClick={submitTag} aria-label="Add tag">
                <PlusIcon size={14} />
              </button>
            </div>
          ) : (
            <button type="button" className="pl-menu-new-btn" onClick={() => setCreatingTag(true)}>
              <PlusIcon size={14} />
              New tag
            </button>
          )}
        </>
      ) : null}
    </div>
  );
}
