import type { LibraryItem } from "../types";
import { MusicIcon } from "./Icons";

/** 2×2 collage of track artwork, the way playlists are usually shown. */
export function PlaylistArt({
  items,
  size = 44,
  className = "",
}: {
  items: LibraryItem[];
  size?: number;
  className?: string;
}) {
  const single = items.length === 1;
  // Repeat artwork to fill the 2×2 grid, like other players do.
  const cells =
    items.length === 0
      ? []
      : Array.from({ length: single ? 1 : 4 }, (_, index) => items[index % items.length]);

  return (
    <span
      className={`pl-art ${single ? "is-single" : ""} ${className}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {cells.length === 0 ? (
        <span className="pl-art-cell pl-art-empty">
          <MusicIcon size={Math.round(size * 0.36)} />
        </span>
      ) : (
        cells.map((item, index) => (
          <span key={`${item.id}-${index}`} className="pl-art-cell">
            {item.thumbnail ? (
              <img src={item.thumbnail} alt="" loading="lazy" referrerPolicy="no-referrer" />
            ) : (
              <span className="pl-art-empty">
                <MusicIcon size={Math.round(size * 0.28)} />
              </span>
            )}
          </span>
        ))
      )}
    </span>
  );
}
