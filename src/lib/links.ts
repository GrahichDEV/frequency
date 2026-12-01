/**
 * What a pasted link points at, as far as plain URL parsing can tell:
 *  - "playlist": the link is a playlist page itself → open the "Save playlist" panel.
 *  - "item-in-playlist": one item opened from a playlist → save the item, offer "Save all".
 *  - "single": one item, no playlist attached.
 *  - "unknown": another site; yt-dlp decides (the info call reports playlists).
 */
export type LinkKind =
  | { kind: "playlist" }
  | { kind: "item-in-playlist"; listId: string }
  | { kind: "single" }
  | { kind: "unknown" };

const VIDEO_HOSTS = new Set(["youtube.com", "youtube-nocookie.com"]);
const SHORT_HOSTS = new Set(["youtu.be"]);

function parse(raw: string): URL | null {
  const text = raw.trim();
  if (!text || /\s/.test(text)) return null;
  try {
    return new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
}

/**
 * Lists that are not a fixed playlist: auto-generated mixes ("RD…") change on every
 * visit and never end, so "Save all" is not offered for them.
 */
function realList(list: string | null): string | null {
  if (!list || /^RD/.test(list)) return null;
  return list;
}

export function classifyLink(raw: string): LinkKind {
  const url = parse(raw);
  if (!url) return { kind: "unknown" };
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
  const list = realList(url.searchParams.get("list"));

  if (VIDEO_HOSTS.has(host)) {
    if (url.pathname === "/playlist") return list ? { kind: "playlist" } : { kind: "unknown" };
    const item =
      (url.pathname === "/watch" && Boolean(url.searchParams.get("v"))) ||
      /^\/(shorts|live|embed)\/[\w-]+/.test(url.pathname);
    if (item) return list ? { kind: "item-in-playlist", listId: list } : { kind: "single" };
    return { kind: "unknown" };
  }
  if (SHORT_HOSTS.has(host)) {
    return list ? { kind: "item-in-playlist", listId: list } : { kind: "single" };
  }
  return { kind: "unknown" };
}
