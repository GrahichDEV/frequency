import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import type { LinkItem, Track } from "../types";
import { addonUrl, useAddons } from "./addons";
import { cleanTitle } from "./format";

/**
 * The `link-player` capability (docs/addons.md): an add-on that plays links without
 * saving files. Its items show up as tracks whose `path` is an `addon:<id>:<item>`
 * ref (also how playlists store them) and whose `src` is the add-on's media route.
 */

const PREFIX = "addon:";
/** Last known items per add-on, so playlist rows keep their titles while it is off. */
const CACHE_KEY = "frequency.linkItems";

/** The title bar's choice for pasted links while a link-player add-on runs. */
export type PasteAction = "stream" | "save";

export function linkRef(addonId: string, itemId: string): string {
  return `${PREFIX}${addonId}:${itemId}`;
}

export function isLinkRef(path: string | null | undefined): boolean {
  return Boolean(path && path.startsWith(PREFIX));
}

/** `addon:<addonId>:<itemId>` → its parts (ids never contain ":"). */
export function parseLinkRef(path: string | null | undefined): { addonId: string; itemId: string } | null {
  if (!path || !path.startsWith(PREFIX)) return null;
  const [addonId, itemId, extra] = path.slice(PREFIX.length).split(":");
  if (!addonId || !itemId || extra !== undefined) return null;
  return { addonId, itemId };
}

export function trackFromLink(addonId: string, item: LinkItem, running: boolean): Track {
  const ref = linkRef(addonId, item.id);
  return {
    key: ref,
    title: cleanTitle(item.title || item.url),
    channel: item.channel ?? null,
    channelUrl: null,
    mode: "mp3",
    thumbnail: item.thumbnail ?? null,
    duration: item.duration ?? null,
    size: null,
    addedAt: item.addedAt ?? null,
    path: ref,
    status: "ready",
    percent: null,
    error: null,
    jobId: null,
    missing: false,
    url: item.url,
    tags: [],
    category: "Streaming",
    src: addonUrl(addonId, `/v1/link/media/${encodeURIComponent(item.id)}`),
    stream: {
      addonId,
      itemId: item.id,
      available: running && item.available,
      note: running ? (item.available ? null : (item.note ?? "This item can't be played right now.")) : "Its add-on is off.",
    },
  };
}

/** A ref nothing is known about any more (add-on removed, item gone). */
function unknownTrack(addonId: string, itemId: string, note: string): Track {
  return {
    ...trackFromLink(addonId, { id: itemId, url: "", title: "Unavailable item", channel: null, thumbnail: null, duration: null, addedAt: 0, available: false, note }, true),
    url: null,
    addedAt: null,
  };
}

function readCache(): Record<string, LinkItem[]> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(CACHE_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export interface LinkPlayer {
  /** The running add-on that plays links, or null (then no link UI is shown). */
  addonId: string | null;
  /**
   * The add-on's `quality` choice setting, when it declares one: shown in the title
   * bar while Stream is on, instead of the download qualities.
   */
  quality: { value: string; options: { value: string; label: string }[]; set: (value: string) => void } | null;
  items: LinkItem[];
  /** The add-on's items as tracks, in its order. */
  tracks: Track[];
  refresh: () => Promise<void>;
  /** Adds a link to the add-on's list (details are optional hints). */
  add: (url: string, hints?: Partial<Pick<LinkItem, "title" | "channel" | "thumbnail" | "duration">>) => Promise<Track>;
  remove: (track: Track) => Promise<void>;
  /** Resolves an item now so it starts at once; `force` gets a fresh address. */
  prefetch: (track: Track, force?: boolean) => Promise<void>;
  /** The track for a playlist entry that is an `addon:` ref (unavailable when it can't play). */
  refTrack: (ref: string) => Track | null;
}

export function useLinkPlayer(): LinkPlayer {
  const { withCapability } = useAddons();
  const provider = withCapability("link-player")[0] ?? null;
  const addonId = provider?.id ?? null;
  const qualitySpec = provider?.settingsSchema.find((spec) => spec.key === "quality" && spec.type === "choice");
  const quality = useMemo<LinkPlayer["quality"]>(() => {
    if (!provider || !qualitySpec?.options?.length) return null;
    const current = provider.settings?.quality;
    return {
      value: typeof current === "string" ? current : String(qualitySpec.default ?? qualitySpec.options[0].value),
      options: qualitySpec.options,
      set: (value: string) => {
        void api.addonsSetSettings(provider.id, { ...provider.settings, quality: value }).catch(() => undefined);
      },
    };
  }, [provider, qualitySpec]);
  const [items, setItems] = useState<LinkItem[]>([]);
  const [cache, setCache] = useState<Record<string, LinkItem[]>>(readCache);
  const itemsRef = useRef<LinkItem[]>([]);
  itemsRef.current = items;

  const remember = useCallback((id: string, list: LinkItem[]) => {
    setItems(list);
    setCache((current) => {
      const next = { ...current, [id]: list };
      try {
        window.localStorage.setItem(CACHE_KEY, JSON.stringify(next));
      } catch {
        // Only a display cache.
      }
      return next;
    });
  }, []);

  const refresh = useCallback(async () => {
    if (!addonId) {
      setItems([]);
      return;
    }
    try {
      const answer = await api.addonsCall<{ items?: LinkItem[] }>(addonId, "GET", "/v1/link/items");
      remember(addonId, Array.isArray(answer?.items) ? answer.items : []);
    } catch {
      // Keep what we had; the add-on may be restarting.
    }
  }, [addonId, remember]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const tracks = useMemo(
    () => (addonId ? items.map((item) => trackFromLink(addonId, item, true)) : []),
    [addonId, items],
  );

  const add = useCallback<LinkPlayer["add"]>(
    async (url, hints) => {
      if (!addonId) throw new Error("No add-on plays links right now.");
      const answer = await api.addonsCall<{ item: LinkItem }>(addonId, "POST", "/v1/link/items", { url, ...hints });
      const item = answer?.item;
      if (!item?.id) throw new Error("The add-on gave no item back.");
      const current = itemsRef.current;
      const list = current.some((entry) => entry.id === item.id)
        ? current.map((entry) => (entry.id === item.id ? item : entry))
        : [item, ...current];
      itemsRef.current = list;
      remember(addonId, list);
      return trackFromLink(addonId, item, true);
    },
    [addonId, remember],
  );

  const remove = useCallback<LinkPlayer["remove"]>(
    async (track) => {
      const stream = track.stream;
      if (!stream) return;
      await api.addonsCall(stream.addonId, "DELETE", `/v1/link/items/${encodeURIComponent(stream.itemId)}`);
      if (stream.addonId === addonId) {
        const list = itemsRef.current.filter((entry) => entry.id !== stream.itemId);
        itemsRef.current = list;
        remember(stream.addonId, list);
      }
    },
    [addonId, remember],
  );

  const prefetch = useCallback<LinkPlayer["prefetch"]>(async (track, force = false) => {
    const stream = track.stream;
    if (!stream?.available) return;
    await api.addonsCall(
      stream.addonId,
      "POST",
      `/v1/link/prefetch/${encodeURIComponent(stream.itemId)}${force ? "?force=1" : ""}`,
    );
  }, []);

  const refTrack = useCallback(
    (ref: string): Track | null => {
      const parsed = parseLinkRef(ref);
      if (!parsed) return null;
      const running = parsed.addonId === addonId;
      const list = running ? items : (cache[parsed.addonId] ?? []);
      const item = list.find((entry) => entry.id === parsed.itemId);
      if (item) return trackFromLink(parsed.addonId, item, running);
      return unknownTrack(
        parsed.addonId,
        parsed.itemId,
        running ? "No longer in the streaming list." : "Its add-on is off.",
      );
    },
    [addonId, items, cache],
  );

  return { addonId, quality, items, tracks, refresh, add, remove, prefetch, refTrack };
}
