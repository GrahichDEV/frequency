import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { convertFileSrc } from "@tauri-apps/api/core";
import { api } from "./api";
import type {
  Artist,
  Settings,
  EnvInfo,
  JobProgress,
  LibraryFilter,
  LibraryItem,
  Mode,
  PendingDownload,
  PhoneSend,
  PhoneSendUpdate,
  Playlist,
  PlaylistEntry,
  PlaylistInfo,
  ScannedFile,
  StreamHeaders,
  Track,
} from "./types";
import { cleanTitle, formatBytes } from "./lib/format";
import { useTauriEvent } from "./lib/useTauriEvent";
import { classifyLink } from "./lib/links";
import { usePlayback } from "./lib/usePlayback";
import { isLinkRef, parseLinkRef, useLinkPlayer, type PasteAction } from "./lib/linkPlayer";
import { useMiniPlayer } from "./lib/useMiniPlayer";
import { MINI_ENABLED_KEY, MINI_VIDEO_KEY } from "./mini/protocol";
import { DISCORD_CONFIGURED, useDiscordPresence } from "./lib/useDiscordPresence";
import { useUpdater } from "./lib/useUpdater";
import { UpdateBanner } from "./components/UpdateBanner";

const DISCORD_KEY = "frequency.discord";
const LINK_MODE_KEY = "frequency.linkMode";
import { MP3_QUALITIES, MP4_QUALITIES, TitleBar } from "./components/TitleBar";
import { Sidebar } from "./components/Sidebar";
import { LibraryGrid, LibraryTable } from "./components/Library";
import { FolderIcon } from "./components/Icons";
import { NowPlayingView } from "./components/NowPlayingView";
import { PlaylistView } from "./components/PlaylistView";
import { SettingsView } from "./components/SettingsView";
import { ArtistAvatar } from "./components/ArtistAvatar";
import { PlayerBar } from "./components/PlayerBar";
import { PlaylistSaveSheet, type PlaylistSaveRequest } from "./components/PlaylistSaveSheet";
import {
  CloseIcon,
  CloudIcon,
  CopyIcon,
  DownloadIcon,
  FolderIcon as RevealIcon,
  LinkIcon,
  NextFilled,
  PencilIcon,
  PlayFilled,
  PlusIcon,
  QueueIcon,
  SwapIcon,
  TagIcon,
  TrashIcon,
  UserIcon,
} from "./components/Icons";
import { ContextMenu, menuAt, type MenuItem, type MenuRequest } from "./components/ContextMenu";
import { REDOWNLOAD_OPTIONS } from "./components/RedownloadMenu";
import { openUrl } from "@tauri-apps/plugin-opener";

const URL_LIKE = /^(https?:\/\/|[\w-]+\.[a-z]{2,}\/)/i;

/** yt-dlp processes the download queue runs at once, and per "Save playlist" batch. */
const MAX_ACTIVE_DOWNLOADS = 3;
const MAX_ACTIVE_PER_BATCH = 2;

/**
 * A "Save playlist" run: its downloads go through the normal queue, and each finished
 * one is put into the Frequency playlist at its position in the source playlist.
 * Lives in memory only: closing the app mid-batch drops the items not started or not
 * finished yet; finished ones are already in library.json and the playlist.
 */
/**
 * A link sent from the phone, while the PC works on it: one download in the queue, a
 * playlist being listed, a "Save playlist" batch, or an add to the streaming list.
 */
type PhoneJob =
  | { kind: "single"; seen: boolean }
  | { kind: "listing" }
  | { kind: "batch"; batchId: string }
  | { kind: "stream" };

interface PlaylistBatch {
  id: string;
  name: string;
  playlistId: string | null;
  /** Downloads in this batch (entries already in the library are not counted). */
  total: number;
  done: number;
  failed: number;
  skipped: number;
  inLibrary: number;
  unavailable: number;
  /** Library path → 1-based source position, for ordering inside the playlist. */
  positions: Map<string, number>;
}

/** Inserts `path` into a playlist so batch items stay in source order. */
function placeInPlaylist(paths: string[], path: string, index: number, positions: Map<string, number>): string[] {
  const rest = paths.filter((entry) => entry !== path);
  const before = rest.findIndex((entry) => (positions.get(entry) ?? -1) > index);
  if (before === -1) return [...rest, path];
  return [...rest.slice(0, before), path, ...rest.slice(before)];
}

type View =
  | { kind: "library" }
  | { kind: "player" }
  | { kind: "settings" }
  | { kind: "playlist"; id: string };

/** "C:\\Music\\01 - Song.mp3" → "01 - Song". */
function fileStem(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  return name.replace(/\.[^.]+$/, "");
}

/**
 * A file found in the library folder or a source folder, as a library entry. Title,
 * artist (shown as the channel), duration and cover come from the file's own tags when
 * it has them (ID3, MP4 atoms, …; read by the scanner), otherwise from the file name.
 */
function scannedToItem(file: ScannedFile): LibraryItem {
  return {
    id: `scan-${file.path.toLowerCase()}`,
    path: file.path,
    title: cleanTitle(file.title),
    channel: file.artist ?? null,
    channelUrl: null,
    mode: file.mode,
    size: file.size,
    thumbnail: file.cover ? convertFileSrc(file.cover) : null,
    duration: file.duration ? Math.round(file.duration) : null,
    addedAt: Date.now(),
    url: null,
    tags: [],
    category: file.category,
  };
}

function trackFromItem(item: LibraryItem): Track {
  return {
    key: item.id,
    title: cleanTitle(item.title),
    channel: item.channel,
    channelUrl: item.channelUrl ?? null,
    mode: item.mode,
    thumbnail: item.thumbnail,
    duration: item.duration,
    size: item.size,
    addedAt: item.addedAt,
    path: item.path,
    status: "ready",
    percent: null,
    error: null,
    jobId: item.id,
    missing: item.size == null,
    url: item.url ?? null,
    tags: item.tags ?? [],
    category: item.category ?? null,
  };
}

function trackFromPending(download: PendingDownload): Track {
  const status =
    download.status === "error" || download.status === "canceled"
      ? "error"
      : download.status === "processing"
        ? "processing"
        : "pending";
  return {
    key: download.id,
    title: download.title ? cleanTitle(download.title) : download.url,
    channel: download.channel,
    channelUrl: download.channelUrl ?? null,
    mode: download.mode,
    thumbnail: download.thumbnail,
    duration: download.duration,
    size: null,
    addedAt: null,
    path: null,
    status,
    percent: download.percent,
    error: download.error,
    jobId: download.jobId,
    missing: false,
    url: download.url,
    tags: [],
    queued: download.status === "queued",
  };
}

/** Works out the YouTube id from the saved URL or the `[id]` suffix of the file. */
const YOUTUBE_ID = /(?:youtu\.be\/|[?&]v=|\/shorts\/)([\w-]{11})/;
const FILE_ID = /\[([\w-]{11})\]/;

function youtubeIdOf(item: LibraryItem): string | null {
  const fromUrl = item.url?.match(YOUTUBE_ID)?.[1];
  if (fromUrl) return fromUrl;
  const fromPath = item.path?.match(FILE_ID)?.[1];
  if (fromPath) return fromPath;
  return item.title?.match(FILE_ID)?.[1] ?? null;
}

/** Re-attaches thumbnails (and download URLs) to tracks that lost them. */
function withThumbnails(items: LibraryItem[]): { items: LibraryItem[]; changed: boolean } {
  let changed = false;
  const next = items.map((item) => {
    const id = youtubeIdOf(item);
    if (!id) return item;

    const thumbnail = item.thumbnail ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    const url = item.url ?? `https://www.youtube.com/watch?v=${id}`;
    if (thumbnail === item.thumbnail && url === item.url) return item;

    changed = true;
    return { ...item, thumbnail, url };
  });
  return { items: next, changed };
}
export default function App() {
  const [env, setEnv] = useState<EnvInfo | null>(null);
  const [engineError, setEngineError] = useState<string | null>(null);

  const [library, setLibrary] = useState<LibraryItem[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [groupBy, setGroupBy] = useState<"tracks" | "artists" | "folder">("tracks");
  const groupByArtist = groupBy === "artists";
  const groupByFolder = groupBy === "folder";
  const [artistFilter, setArtistFilter] = useState<string | null>(null);
  const [artists, setArtists] = useState<Artist[]>([]);
  const [syncingPhotos, setSyncingPhotos] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);

  const refreshLibrary = useCallback(async () => {
    const [doc, artistList, envInfo] = await Promise.all([
      api.library(),
      api.artists(),
      api.environment(),
    ]);
    const restored = withThumbnails(doc.items ?? []);
    setLibrary(restored.items);
    if (restored.changed) void api.saveLibrary(restored.items, doc.playlists ?? []);
    setPlaylists(doc.playlists ?? []);
    setArtists(artistList);
    setEnv(envInfo);
  }, []);



  const [pending, setPending] = useState<PendingDownload[]>([]);
  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [query, setQuery] = useState("");

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [view, setView] = useState<View>({ kind: "library" });
  const [isFullscreen, setIsFullscreen] = useState(false);

  const [videoEnabled, setVideoEnabled] = useState(
    () => window.localStorage.getItem("grabbit.video") !== "off",
  );
  const [ambientEnabled, setAmbientEnabled] = useState(
    () => window.localStorage.getItem("grabbit.ambient") !== "off",
  );

  const [miniEnabled, setMiniEnabled] = useState(
    () => window.localStorage.getItem(MINI_ENABLED_KEY) !== "off",
  );
  const [miniVideo, setMiniVideo] = useState(
    () => window.localStorage.getItem(MINI_VIDEO_KEY) !== "off",
  );
  // Discord "Listening to Frequency" status: on unless the user turned it off.
  const [discordEnabled, setDiscordEnabled] = useState(
    () => window.localStorage.getItem(DISCORD_KEY) !== "off",
  );

  const [addMode, setAddMode] = useState<Mode>("mp4");
  const [addQuality, setAddQuality] = useState("1080");

  const stageRef = useRef<HTMLDivElement | null>(null);
  const playback = usePlayback(stageRef);
  const {
    state: player,
    mediaRef,
    handlers,
    load: loadTrack,
    unload,
    next,
    enqueue,
    peekNext,
    actions,
  } = playback;

  // An add-on with the `link-player` capability: stream links without saving them.
  const linkPlayer = useLinkPlayer();
  const linkPlayerRef = useRef(linkPlayer);
  linkPlayerRef.current = linkPlayer;
  const streamingOn = linkPlayer.addonId !== null;
  // Stream | Save for pasted links (title bar), remembered like MP4 | MP3.
  const [linkMode, setLinkMode] = useState<PasteAction>(() =>
    window.localStorage.getItem(LINK_MODE_KEY) === "save" ? "save" : "stream",
  );
  useEffect(() => {
    window.localStorage.setItem(LINK_MODE_KEY, linkMode);
  }, [linkMode]);

  const pendingRef = useRef<PendingDownload[]>([]);
  pendingRef.current = pending;
  const libraryRef = useRef<LibraryItem[]>([]);
  libraryRef.current = library;
  const playlistsRef = useRef<Playlist[]>([]);
  playlistsRef.current = playlists;
  const artistsRef = useRef<Artist[]>([]);
  artistsRef.current = artists;
  const jobLocalRef = useRef<Map<string, string>>(new Map());
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const ready = Boolean(env?.ytDlp);

  // First run installs yt-dlp quietly in the background; only failures surface.
  const prepareEngine = useCallback(async () => {
    setEngineError(null);
    try {
      await api.ensureEngine();
      setEnv(await api.environment());
    } catch (cause) {
      setEngineError(String(cause));
    }
  }, []);

  useEffect(() => {
    let alive = true;
    api
      .environment()
      .then((info) => {
        if (!alive) return;
        setEnv(info);
        if (!info.ytDlp) void prepareEngine();
      })
      .catch((cause) => {
        if (alive) setEngineError(String(cause));
      });
    api
      .library()
      .then((doc) => {
        if (!alive) return;
        const restored = withThumbnails(doc.items ?? []);
    setLibrary(restored.items);
    if (restored.changed) void api.saveLibrary(restored.items, doc.playlists ?? []);
        setPlaylists(doc.playlists ?? []);
      })
      .catch(() => undefined);

    api
      .artists()
      .then((list) => {
        if (alive) setArtists(list);
      })
      .catch(() => undefined);

    api
      .settings()
      .then((loaded) => {
        if (alive) setSettings(loaded);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [prepareEngine]);

  useEffect(() => {
    setAddQuality(addMode === "mp3" ? "320" : "1080");
  }, [addMode]);

  // Native tooltips (the little OS popups from `title=`) make the shell feel
  // like a web page, so they are stripped everywhere — `aria-label` stays for
  // accessibility. The observer covers elements React re-renders.
  useEffect(() => {
    const strip = (root: ParentNode) => {
      if (root instanceof Element) root.removeAttribute("title");
      root.querySelectorAll?.("[title]").forEach((node) => node.removeAttribute("title"));
    };
    strip(document.body);
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes") {
          const target = record.target as Element;
          if (target.hasAttribute("title")) target.removeAttribute("title");
        } else {
          record.addedNodes.forEach((node) => {
            if (node instanceof Element) strip(node);
          });
        }
      }
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["title"],
    });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    window.localStorage.setItem("grabbit.video", videoEnabled ? "on" : "off");
  }, [videoEnabled]);

  useEffect(() => {
    window.localStorage.setItem("grabbit.ambient", ambientEnabled ? "on" : "off");
  }, [ambientEnabled]);

  useEffect(() => {
    window.localStorage.setItem(MINI_ENABLED_KEY, miniEnabled ? "on" : "off");
    window.localStorage.setItem(MINI_VIDEO_KEY, miniVideo ? "on" : "off");
  }, [miniEnabled, miniVideo]);

  useEffect(() => {
    window.localStorage.setItem(DISCORD_KEY, discordEnabled ? "on" : "off");
  }, [discordEnabled]);

  useEffect(() => {
    const sync = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);

  // ---- library persistence -------------------------------------------------
  const saveArtists = useCallback((next: Artist[]) => {
    void api.saveArtists(next).catch(() => undefined);
  }, []);

  const upsertArtist = useCallback(
    (name: string, patch: Partial<Artist>) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      setArtists((current) => {
        const existing = current.find((entry) => entry.name === trimmed);
        const merged: Artist = {
          name: trimmed,
          channelUrl: patch.channelUrl ?? existing?.channelUrl ?? null,
          avatar: patch.avatar ?? existing?.avatar ?? null,
          avatarPath: patch.avatarPath ?? existing?.avatarPath ?? null,
          updatedAt: Date.now(),
        };
        const next = existing
          ? current.map((entry) => (entry.name === trimmed ? merged : entry))
          : [...current, merged];
        saveArtists(next);
        return next;
      });
    },
    [saveArtists],
  );

  const notify = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast((current) => (current === message ? null : current)), 4200);
  }, []);

  const changeMediaDir = useCallback(
    async (path: string) => {
      const next = await api.setMediaDir(path);
      setSettings(next);
      await refreshLibrary();
    },
    [refreshLibrary],
  );

  const importLibraryFile = useCallback(
    async (file: string) => {
      const count = await api.importLibrary(file);
      await refreshLibrary();
      notify(count === 1 ? "Imported 1 track" : `Imported ${count} tracks`);
    },
    [notify, refreshLibrary],
  );

  const persist = useCallback((items: LibraryItem[], lists: Playlist[]) => {
    void api.saveLibrary(items, lists).catch(() => undefined);
  }, []);


  const [selectMode, setSelectMode] = useState(false);

  // Selection mode is sticky: holding Shift/Ctrl opens it, but releasing the key
  // keeps it — scrolling and clicking stay in select mode until it is closed.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelectMode(false);
        return;
      }
      if (event.shiftKey || event.ctrlKey) setSelectMode(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const [sourceInfo, setSourceInfo] = useState<{ path: string; available: boolean; files: number }[]>([]);
  const [scanning, setScanning] = useState(false);

  const refreshSources = useCallback(async () => {
    try {
      setSourceInfo(await api.sourceInfo());
    } catch {
      setSourceInfo([]);
    }
  }, []);

  /** Indexes every folder source and adds anything the library does not know yet. */
  const scanAndMerge = useCallback(async () => {
    setScanning(true);
    try {
      const files = await api.scanSources();
      const byPath = new Map(files.map((file) => [file.path.toLowerCase(), file] as const));
      setLibrary((current) => {
        const known = new Set(current.map((item) => item.path.toLowerCase()));
        const additions = files
          .filter((file) => !known.has(file.path.toLowerCase()))
          .map<LibraryItem>(scannedToItem);
        // Fill in what earlier scans couldn't know (folder, tags, cover); never overwrite
        // what a download or the user already set.
        const refreshed = current.map((item) => {
          const file = byPath.get(item.path.toLowerCase());
          if (!file) return item;
          const patch: Partial<LibraryItem> = {};
          if (item.category == null && file.category) patch.category = file.category;
          if (!item.channel && file.artist) patch.channel = file.artist;
          if (!item.thumbnail && file.cover) patch.thumbnail = convertFileSrc(file.cover);
          if (item.duration == null && file.duration) patch.duration = Math.round(file.duration);
          if (item.id.startsWith("scan-") && file.artist && item.title === cleanTitle(fileStem(file.path))) {
            patch.title = cleanTitle(file.title);
          }
          return Object.keys(patch).length ? { ...item, ...patch } : item;
        });
        if (additions.length === 0 && refreshed.every((item, index) => item === current[index])) {
          return current;
        }
        const next = [...refreshed, ...additions];
        persist(next, playlistsRef.current);
        notify(
          additions.length === 0
            ? "Library is up to date"
            : additions.length === 1
              ? "Indexed 1 new file"
              : `Indexed ${additions.length} new files`,
        );
        return next;
      });
      await refreshSources();
    } catch (error) {
      notify(typeof error === "string" ? error : "Scanning failed.");
    } finally {
      setScanning(false);
    }
  }, [notify, persist, refreshSources]);


  /** Loads whatever the per-source index files already know, without scanning. */
  const hydrateSources = useCallback(async () => {
    try {
      const files = await api.loadSourceIndex();
      if (files.length === 0) return;
      setLibrary((current) => {
        const known = new Set(current.map((item) => item.path.toLowerCase()));
        const additions = files
          .filter((file) => !known.has(file.path.toLowerCase()))
          .map<LibraryItem>(scannedToItem);
        if (additions.length === 0) return current;
        const next = [...current, ...additions];
        persist(next, playlistsRef.current);
        return next;
      });
    } catch {
      // Index files are an optimisation; scanning still works without them.
    }
  }, [persist]);

  const addSource = useCallback(
    async (path: string) => {
      const next = await api.addSource(path);
      setSettings(next);
      await scanAndMerge();
    },
    [scanAndMerge],
  );

  useEffect(() => {
    if (!settings) return;
    void refreshSources();
    void hydrateSources();
  }, [settings, refreshSources, hydrateSources]);

  const removeSource = useCallback(
    async (path: string) => {
      const next = await api.removeSource(path);
      setSettings(next);
      await refreshSources();
    },
    [refreshSources],
  );


  // ---- links sent from the phone (progress reports) ---------------------------
  const phoneJobsRef = useRef<Map<string, PhoneJob>>(new Map());
  const phoneReportedRef = useRef<Map<string, string>>(new Map());
  /** Tells the phone server how a sent link is doing; unchanged states are not resent. */
  const reportPhone = useCallback((update: PhoneSendUpdate) => {
    const key = JSON.stringify(update);
    if (phoneReportedRef.current.get(update.id) === key) return;
    phoneReportedRef.current.set(update.id, key);
    if (update.status === "done" || update.status === "added" || update.status === "failed") {
      phoneJobsRef.current.delete(update.id);
    }
    void api.phoneSendUpdate(update).catch(() => undefined);
  }, []);

  // ---- "Save playlist" batches ----------------------------------------------
  const batchesRef = useRef<Map<string, PlaylistBatch>>(new Map());
  const [batchView, setBatchView] = useState<PlaylistBatch[]>([]);
  /** Local ids of downloads that are settled (finished, failed, canceled): counted once. */
  const settledRef = useRef<Set<string>>(new Set());

  const touchBatches = useCallback(() => {
    setBatchView([...batchesRef.current.values()].map((batch) => ({ ...batch })));
  }, []);

  const endBatch = useCallback(
    (batch: PlaylistBatch, stopped = false) => {
      batchesRef.current.delete(batch.id);
      touchBatches();
      const parts = [`Saved ${batch.done}`];
      if (batch.inLibrary) parts.push(`${batch.inLibrary} already in your library`);
      if (batch.failed) parts.push(`${batch.failed} failed`);
      if (batch.skipped) parts.push(`${batch.skipped} canceled`);
      if (batch.unavailable) parts.push(`${batch.unavailable} unavailable`);
      notify(`${stopped ? "Stopped " : ""}“${batch.name}”: ${parts.join(" · ")}`);
      for (const [phoneId, job] of phoneJobsRef.current) {
        if (job.kind !== "batch" || job.batchId !== batch.id) continue;
        const nothing = batch.done + batch.inLibrary === 0 && batch.total > 0;
        const notes = [];
        if (stopped) notes.push("stopped on the PC");
        if (batch.failed) notes.push(`${batch.failed} failed`);
        reportPhone({
          id: phoneId,
          status: nothing ? "failed" : "done",
          title: batch.name,
          error: nothing
            ? stopped
              ? "Canceled on the PC."
              : "Nothing could be saved."
            : notes.length
              ? notes.join(" · ")
              : null,
          playlist: { name: batch.name, done: batch.done + batch.inLibrary, total: batch.total + batch.inLibrary },
        });
      }
    },
    [notify, touchBatches, reportPhone],
  );

  const batchStep = useCallback(
    (batchId: string, outcome: "done" | "failed" | "skipped") => {
      const batch = batchesRef.current.get(batchId);
      if (!batch) return;
      batch[outcome] += 1;
      if (batch.done + batch.failed + batch.skipped >= batch.total) endBatch(batch);
      else touchBatches();
    },
    [endBatch, touchBatches],
  );

  const finishDownload = useCallback(
    (entry: PendingDownload, snapshot: JobProgress) => {
      if (!snapshot.filePath) return;
      if (settledRef.current.has(entry.id)) return;
      settledRef.current.add(entry.id);
      const item: LibraryItem = {
        id: snapshot.jobId,
        path: snapshot.filePath,
        title: cleanTitle(entry.title ?? snapshot.fileName ?? "Download"),
        channel: entry.channel,
        channelUrl: entry.channelUrl ?? null,
        mode: entry.mode,
        size: snapshot.fileSize,
        thumbnail: entry.thumbnail,
        duration: entry.duration,
        addedAt: Date.now(),
        url: entry.url,
      };

      // A playlist batch item goes into its Frequency playlist at its source position.
      // The playlist ref is updated first, so the library save below writes both.
      const batch = entry.batchId ? batchesRef.current.get(entry.batchId) : undefined;
      if (batch?.playlistId && entry.batchIndex !== undefined) {
        const index = entry.batchIndex;
        batch.positions.set(item.path, index);
        const nextLists = playlistsRef.current.map((playlist) =>
          playlist.id === batch.playlistId
            ? { ...playlist, paths: placeInPlaylist(playlist.paths, item.path, index, batch.positions) }
            : playlist,
        );
        playlistsRef.current = nextLists;
        setPlaylists(nextLists);
      }

      // "Keep offline": the file takes the streamed item's place in every playlist,
      // and the item leaves the add-on's list.
      if (entry.streamRef) {
        const ref = entry.streamRef;
        const nextLists = playlistsRef.current.map((playlist) =>
          playlist.paths.includes(ref)
            ? {
                ...playlist,
                paths: playlist.paths
                  .map((path) => (path === ref ? item.path : path))
                  .filter((path, index, all) => all.indexOf(path) === index),
              }
            : playlist,
        );
        playlistsRef.current = nextLists;
        setPlaylists(nextLists);
        const stream = parseLinkRef(ref);
        if (stream) {
          void api
            .addonsCall(stream.addonId, "DELETE", `/v1/link/items/${encodeURIComponent(stream.itemId)}`)
            .then(() => linkPlayerRef.current.refresh())
            .catch(() => undefined);
        }
      }

      setLibrary((current) => {
        const next = [
          item,
          ...current.filter(
            (row) =>
              row.path !== item.path &&
              // A re-downloaded track must not leave a ghost "missing" entry behind,
              // even when the new file lands under a different name.
              !(row.url && item.url && row.url === item.url && row.size === null),
          ),
        ];
        persist(next, playlistsRef.current);
        return next;
      });
      if (entry.replaces) {
        const superseded = entry.replaces;
        void api.deleteFile(superseded).catch(() => undefined);
        setLibrary((current) => {
          const next = current.filter((row) => row.path !== superseded);
          persist(next, playlistsRef.current);
          return next;
        });
      }
      setPending((current) => current.filter((row) => row.id !== entry.id));
      if (entry.phoneId && !entry.batchId) reportPhone({ id: entry.phoneId, status: "done", title: item.title });
      if (entry.batchId) batchStep(entry.batchId, "done");
      else notify(entry.streamRef ? `“${item.title}” is kept offline now` : `“${item.title}” is in your library`);
      if (entry.channel) {
        upsertArtist(entry.channel, { channelUrl: entry.channelUrl ?? null });
      }
    },
    [persist, notify, upsertArtist, batchStep, reportPhone],
  );

  /** A batch item that failed or was canceled: dropped from the list and counted. */
  const settleBatchFailure = useCallback(
    (entry: PendingDownload, outcome: "failed" | "skipped") => {
      if (!entry.batchId || settledRef.current.has(entry.id)) return;
      settledRef.current.add(entry.id);
      setPending((current) => current.filter((row) => row.id !== entry.id));
      batchStep(entry.batchId, outcome);
    },
    [batchStep],
  );

  useTauriEvent<JobProgress>("download://progress", (snapshot) => {
    const localId = jobLocalRef.current.get(snapshot.jobId) ?? snapshot.jobId;
    const entry = pendingRef.current.find((row) => row.id === localId);
    if (!entry) return;

    if (snapshot.status === "completed") {
      finishDownload(entry, snapshot);
      return;
    }

    if (snapshot.status === "error" || snapshot.status === "canceled") {
      if (entry.batchId) {
        settleBatchFailure(entry, snapshot.status === "error" ? "failed" : "skipped");
        return;
      }
      setPending((current) =>
        current.map((row) =>
          row.id === entry.id
            ? {
                ...row,
                status: snapshot.status === "error" ? "error" : "canceled",
                error:
                  snapshot.error ?? (snapshot.status === "canceled" ? "Canceled." : "Download failed."),
              }
            : row,
        ),
      );
      return;
    }

    setPending((current) =>
      current.map((row) =>
        row.id === entry.id
          ? {
              ...row,
              status: snapshot.status === "processing" ? "processing" : "downloading",
              percent: snapshot.percent,
            }
          : row,
      ),
    );
  });

  // ---- queueing a download -------------------------------------------------
  // A pasted link becomes a "queued" card at once; the scheduler below starts at most
  // MAX_ACTIVE_DOWNLOADS of them (MAX_ACTIVE_PER_BATCH per playlist batch) at a time.
  const queueDownload = useCallback(
    (
      raw: string,
      formatOverride?: Mode,
      qualityOverride?: string,
      replacePath?: string,
      headers?: StreamHeaders,
      extra?: Partial<PendingDownload>,
    ) => {
      const url = raw.trim();
      if (!url) return;
      const targetMode = formatOverride ?? addMode;
      const targetQuality =
        qualityOverride ?? (targetMode === addMode ? addQuality : targetMode === "mp3" ? "320" : "1080");
      if (!ready) {
        setEngineError("The download engine is still starting up.");
        return;
      }

      const entry: PendingDownload = {
        id: `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        jobId: null,
        url,
        mode: targetMode,
        quality: targetQuality,
        status: "queued",
        percent: null,
        title: null,
        channel: null,
        thumbnail: null,
        duration: null,
        error: null,
        createdAt: Date.now(),
        replaces: replacePath ?? null,
        headers,
        ...extra,
      };

      setPending((current) => [entry, ...current]);
      // A link from the phone must not take the focus from someone typing on the PC.
      if (!entry.phoneId) searchInputRef.current?.blur();
    },
    [addMode, addQuality, ready],
  );

  /** Opens the "Save playlist" panel; set further down, used when a link turns out to be one. */
  const openPlaylistRef = useRef<(url: string) => void>(() => undefined);
  /** The phone's counterpart: saves the whole playlist with the defaults, no panel. */
  const phonePlaylistRef = useRef<(url: string, phoneId: string, mode: Mode, quality: string) => void>(
    () => undefined,
  );

  const runDownload = useCallback(
    async (localId: string) => {
      const entry = pendingRef.current.find((row) => row.id === localId);
      if (!entry) return;
      const alive = () =>
        !settledRef.current.has(localId) && pendingRef.current.some((row) => row.id === localId);
      const patch = (changes: Partial<PendingDownload>) =>
        setPending((current) => current.map((row) => (row.id === localId ? { ...row, ...changes } : row)));

      try {
        let target = entry.url;
        if (entry.prefetched) {
          patch({ status: "starting" });
        } else {
          patch({ status: "fetching" });
          const info = await api.info(entry.url);
          if (!alive()) return;

          // The link is a playlist (album, set, …): let the user choose what to save.
          if (info.playlistCount !== null && !entry.replaces) {
            settledRef.current.add(localId);
            if (entry.phoneId) phoneJobsRef.current.set(entry.phoneId, { kind: "listing" });
            setPending((current) => current.filter((row) => row.id !== localId));
            if (entry.phoneId) phonePlaylistRef.current(entry.url, entry.phoneId, entry.mode, entry.quality);
            else openPlaylistRef.current(entry.url);
            return;
          }

          notify(entry.phoneId ? `Added from your phone: “${cleanTitle(info.title)}”` : `Downloading “${info.title}”`);
          patch({
            title: cleanTitle(info.title),
            channel: info.uploader,
            channelUrl: info.channelUrl ?? null,
            thumbnail: info.thumbnail,
            duration: info.duration,
            status: "starting",
          });
          target = info.webpageUrl ?? entry.url;
        }

        const started = await api.start(target, entry.mode, entry.quality, entry.headers);
        if (!alive()) {
          // Canceled while the process was being started.
          void api.cancel(started.id).catch(() => undefined);
          return;
        }
        jobLocalRef.current.set(started.id, localId);
        patch({ jobId: started.id });

        const snapshot = await api.status(started.id).catch(() => null);
        const current = pendingRef.current.find((row) => row.id === localId);
        if (snapshot && current) {
          if (snapshot.status === "completed") finishDownload(current, snapshot);
          else if (snapshot.status === "error" || snapshot.status === "canceled") {
            if (current.batchId) settleBatchFailure(current, snapshot.status === "error" ? "failed" : "skipped");
            else patch({ status: snapshot.status, error: snapshot.error ?? "Download failed." });
          } else {
            patch({
              status: snapshot.status === "processing" ? "processing" : "downloading",
              percent: snapshot.percent,
            });
          }
        }
      } catch (cause) {
        const current = pendingRef.current.find((row) => row.id === localId);
        if (!current) return;
        if (current.batchId) {
          settleBatchFailure(current, "failed");
          return;
        }
        notify(String(cause));
        patch({ status: "error", error: String(cause) });
      }
    },
    [notify, finishDownload, settleBatchFailure],
  );

  // The scheduler: whenever the list changes, start queued downloads while slots are free.
  const launchedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const ids = new Set(pending.map((row) => row.id));
    for (const id of launchedRef.current) if (!ids.has(id)) launchedRef.current.delete(id);

    const running = (row: PendingDownload) =>
      launchedRef.current.has(row.id) && row.status !== "error" && row.status !== "canceled";
    let active = 0;
    const perBatch = new Map<string, number>();
    for (const row of pending) {
      if (!running(row)) continue;
      active += 1;
      if (row.batchId) perBatch.set(row.batchId, (perBatch.get(row.batchId) ?? 0) + 1);
    }
    if (active >= MAX_ACTIVE_DOWNLOADS) return;

    const waiting = pending
      .filter((row) => row.status === "queued" && !launchedRef.current.has(row.id))
      .sort((a, b) => a.createdAt - b.createdAt || (a.batchIndex ?? 0) - (b.batchIndex ?? 0));
    for (const row of waiting) {
      if (active >= MAX_ACTIVE_DOWNLOADS) break;
      if (row.batchId) {
        const inBatch = perBatch.get(row.batchId) ?? 0;
        if (inBatch >= MAX_ACTIVE_PER_BATCH) continue;
        perBatch.set(row.batchId, inBatch + 1);
      }
      launchedRef.current.add(row.id);
      active += 1;
      void runDownload(row.id);
    }
  }, [pending, runDownload]);

  // Single downloads sent from the phone: their queue state is what the phone shows.
  useEffect(() => {
    const present = new Set<string>();
    for (const row of pending) {
      if (!row.phoneId || row.batchId) continue;
      const job = phoneJobsRef.current.get(row.phoneId);
      if (job?.kind !== "single") continue;
      job.seen = true;
      present.add(row.phoneId);
      const title = row.title;
      if (row.status === "error" || row.status === "canceled") {
        reportPhone({ id: row.phoneId, status: "failed", title, error: row.error ?? "Download failed." });
      } else if (row.status === "queued") {
        reportPhone({ id: row.phoneId, status: "waiting", title });
      } else if (row.status === "processing") {
        reportPhone({ id: row.phoneId, status: "processing", title });
      } else {
        const percent = row.status === "downloading" && row.percent !== null ? Math.floor(row.percent) : null;
        reportPhone({ id: row.phoneId, status: "saving", title, percent });
      }
    }
    // Gone from the list without finishing: canceled on the PC.
    for (const [phoneId, job] of phoneJobsRef.current) {
      if (job.kind === "single" && job.seen && !present.has(phoneId)) {
        reportPhone({ id: phoneId, status: "failed", error: "Canceled on the PC." });
      }
    }
  }, [pending, reportPhone]);

  const [conversion, setConversion] = useState<{
    title: string;
    percent: number;
    done: number;
    total: number;
  } | null>(null);

  useTauriEvent<{ path: string; percent: number }>("convert://progress", (payload) => {
    if (!payload) return;
    setConversion((current) => (current ? { ...current, percent: payload.percent ?? 0 } : current));
  });
  const convertMany = useCallback(
    async (tracks: Track[]) => {
      const targets = tracks.filter(
        (track) =>
          track.path &&
          track.mode !== "mp3" &&
          !/\.mp3$/i.test(track.path) &&
          /\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|ts)$/i.test(track.path),
      );
      if (targets.length === 0) {
        notify("Select videos to convert to MP3.");
        return;
      }

      let done = 0;
      for (const track of targets) {
        try {
          setConversion({
            title: track.title,
            percent: 0,
            done,
            total: targets.length,
          });
          const converted = await api.convertToMp3(track.path as string, "320");
          const item: LibraryItem = {
            id: `mp3-${converted.path.toLowerCase()}`,
            path: converted.path,
            title: track.title,
            channel: track.channel,
            channelUrl: track.channelUrl ?? null,
            mode: "mp3",
            size: converted.size,
            thumbnail: track.thumbnail ?? null,
            duration: track.duration ?? null,
            addedAt: Date.now(),
            url: track.url ?? null,
            tags: track.tags ?? [],
            category: track.category ?? null,
          };
          setLibrary((current) => {
            if (current.some((row) => row.path.toLowerCase() === item.path.toLowerCase())) {
              return current;
            }
            const next = [...current, item];
            persist(next, playlistsRef.current);
            return next;
          });
          done += 1;
        } catch {
          // One bad file must not stop the batch.
        }
      }

      await new Promise((resolve) => window.setTimeout(resolve, 700));
      setConversion(null);
      notify(
        done === 1
          ? "Converted 1 track to MP3"
          : `Converted ${done} of ${targets.length} tracks to MP3`,
      );
    },
    [notify, persist],
  );
  const redownload = useCallback(
    (track: Track, mode: Mode, quality: string) => {
      // Audio from a file we already have is a local extraction, not a download.
      const localSource =
        mode === "mp3" &&
        track.path &&
        track.mode === "mp4" &&
        /\.(mp4|m4v|mov|webm|mkv)$/i.test(track.path);

      if (localSource) {
        void (async () => {
          try {
            setConversion({ title: track.title, percent: 0, done: 0, total: 1 });
            const converted = await api.convertToMp3(track.path as string, quality);
            const item: LibraryItem = {
              id: `mp3-${converted.path.toLowerCase()}`,
              path: converted.path,
              title: track.title,
              channel: track.channel,
              channelUrl: track.channelUrl ?? null,
              mode: "mp3",
              size: converted.size,
              thumbnail: track.thumbnail ?? null,
              duration: track.duration ?? null,
              addedAt: Date.now(),
              url: track.url ?? null,
              tags: track.tags ?? [],
              category: track.category ?? null,
            };
            setLibrary((current) => {
              if (current.some((row) => row.path.toLowerCase() === item.path.toLowerCase())) {
                return current;
              }
              const next = [...current, item];
              persist(next, playlistsRef.current);
              return next;
            });
            setConversion(null);
            notify("Converted to MP3");
          } catch (error) {
            setConversion(null);
            notify(typeof error === "string" ? error : "Could not convert that file.");
          }
        })();
        return;
      }

      if (!track.url) {
        notify("This track has no saved link to download again.");
        return;
      }
      void queueDownload(track.url, mode, quality, track.path ?? undefined);
    },
    [notify, persist, queueDownload],
  );

  const cancelDownload = useCallback((track: Track) => {
    const entry = pendingRef.current.find(
      (row) => row.id === track.key || (track.jobId !== null && row.jobId === track.jobId),
    );
    if (!entry) return;
    if (entry.jobId) {
      void api.cancel(entry.jobId).catch(() => undefined);
      jobLocalRef.current.delete(entry.jobId);
    }
    if (entry.batchId) {
      settleBatchFailure(entry, "skipped");
      return;
    }
    settledRef.current.add(entry.id);
    setPending((current) => current.filter((row) => row.id !== entry.id));
  }, [settleBatchFailure]);

  // ---- derived lists -------------------------------------------------------
  // Items a link-player add-on streams sit in the library next to the files, newest
  // first like everything else (without any, the order stays exactly as before).
  const tracks = useMemo(() => {
    const saved = library.map(trackFromItem);
    const finished =
      linkPlayer.tracks.length === 0
        ? saved
        : [...saved, ...linkPlayer.tracks].sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0));
    return [...pending.map(trackFromPending), ...finished];
  }, [pending, library, linkPlayer.tracks]);

  // The "Streaming" chip goes away with the add-on.
  useEffect(() => {
    if (!streamingOn && filter === "streaming") setFilter("all");
  }, [streamingOn, filter]);

  const urlLike = URL_LIKE.test(query.trim());

  const activePlaylist =
    view.kind === "playlist" ? (playlists.find((entry) => entry.id === view.id) ?? null) : null;

  /**
   * The tracks of a playlist in order: library files, and `addon:` refs to items an
   * add-on streams (shown as unavailable while that add-on is off). Refs to files
   * that are gone are skipped, as before.
   */
  const { refTrack } = linkPlayer;
  const resolvePlaylist = useCallback(
    (playlist: Playlist): Track[] => {
      const byPath = new Map(library.map((item) => [item.path, item]));
      const out: Track[] = [];
      for (const path of playlist.paths) {
        if (isLinkRef(path)) {
          const track = refTrack(path);
          if (track) out.push(track);
          continue;
        }
        const item = byPath.get(path);
        if (item) out.push(trackFromItem(item));
      }
      return out;
    },
    [library, refTrack],
  );

  const playlistArt = useCallback(
    (playlist: Playlist): LibraryItem[] =>
      resolvePlaylist(playlist)
        .filter((track) => track.thumbnail)
        .slice(0, 4)
        .map((track) => ({
          id: track.key,
          path: track.path ?? track.key,
          title: track.title,
          channel: track.channel,
          mode: track.mode,
          size: track.size,
          thumbnail: track.thumbnail,
          duration: track.duration,
          addedAt: track.addedAt ?? 0,
        })),
    [resolvePlaylist],
  );

  const playlistTracks = useMemo(
    () => (activePlaylist ? resolvePlaylist(activePlaylist) : ([] as Track[])),
    [activePlaylist, resolvePlaylist],
  );

  const matchesView = useCallback(
    (track: Track) => {
      const needle = urlLike ? "" : query.trim().toLowerCase();
      // A search looks across the whole library, ignoring the artist chip.
      if (artistFilter && !needle && (track.channel ?? "").trim() !== artistFilter) return false;
      if (filter === "video" && track.mode !== "mp4") return false;
      if (filter === "audio" && track.mode !== "mp3") return false;
      if (filter === "streaming" && !track.stream) return false;
      if (!needle) return true;
      return (
        track.title.toLowerCase().includes(needle) ||
        (track.channel ?? "").toLowerCase().includes(needle) ||
        (track.tags ?? []).some((tag) => tag.includes(needle))
      );
    },
    [filter, query, urlLike, artistFilter],
  );

  const visible = useMemo(() => tracks.filter(matchesView), [tracks, matchesView]);

  const artistGroups = useMemo(() => {
    const groups = new Map<string, Track[]>();
    for (const track of visible) {
      const key = (track.channel ?? "").trim() || "Unknown artist";
      const list = groups.get(key);
      if (list) list.push(track);
      else groups.set(key, [track]);
    }
    return [...groups.entries()].sort(
      (left, right) => right[1].length - left[1].length || left[0].localeCompare(right[0]),
    );
  }, [visible]);
  const artistAvatar = useCallback(
    (name: string) => {
      const artist = artists.find((entry) => entry.name === name);
      if (!artist) return null;
      // Prefer the copy on disk so nothing hits the network on startup.
      if (artist.avatarPath) {
        try {
          return convertFileSrc(artist.avatarPath);
        } catch {
          // Fall back to the remote URL below.
        }
      }
      return artist.avatar;
    },
    [artists],
  );

  const syncArtistPhotos = useCallback(async () => {
    setSyncingPhotos(true);
    for (const artist of artistsRef.current) {
      const source =
        artist.channelUrl ??
        libraryRef.current.find((item) => (item.channel ?? "").trim() === artist.name)?.url ??
        null;
      if (!source) continue;
      try {
        const art = await api.channelArt(source);
        if (art.avatar) {
          upsertArtist(artist.name, {
            avatar: art.avatar,
            avatarPath: art.path ?? undefined,
            channelUrl: artist.channelUrl ?? source,
          });
        }
      } catch {
        // Keep the previous picture when the lookup fails.
      }
    }
    setSyncingPhotos(false);
  }, [upsertArtist]);

  // Seed the artist store once from the library, then fill in missing pictures.
  const seededRef = useRef(false);
  useEffect(() => {
    if (seededRef.current || artists.length > 0 || library.length === 0) return;
    const seen = new Map<string, string | null>();
    for (const item of library) {
      const name = (item.channel ?? "").trim();
      if (!name || seen.has(name)) continue;
      seen.set(name, item.channelUrl ?? null);
    }
    if (seen.size === 0) return;
    seededRef.current = true;
    const seeded: Artist[] = [...seen].map(([name, channelUrl]) => ({
      name,
      channelUrl,
      avatar: null,
      avatarPath: null,
      updatedAt: Date.now(),
    }));
    setArtists(seeded);
    saveArtists(seeded);
  }, [artists.length, library, saveArtists]);

  const resolvedRef = useRef(false);
  useEffect(() => {
    // Wait for the download engine: the lookup shells out to yt-dlp.
    if (!ready) return;
    if (resolvedRef.current) return;
    // Also covers artists that only have a remote URL: they get a local copy.
    const missing = artists.filter((artist) => !artist.avatarPath);
    if (missing.length === 0) return;
    const sourceFor = (name: string, channelUrl: string | null) =>
      channelUrl ?? library.find((item) => (item.channel ?? "").trim() === name)?.url ?? null;
    if (!missing.some((artist) => sourceFor(artist.name, artist.channelUrl))) return;

    resolvedRef.current = true;
    void (async () => {
      for (const artist of missing) {
        const source = sourceFor(artist.name, artist.channelUrl);
        if (!source) continue;
        try {
          const art = await api.channelArt(source);
          if (art.avatar) {
            upsertArtist(artist.name, {
              avatar: art.avatar,
              avatarPath: art.path ?? undefined,
              channelUrl: artist.channelUrl ?? source,
            });
          }
        } catch {
          // Leave it without a picture.
        }
      }
    })();
  }, [artists, library, upsertArtist, ready]);
  const folderGroups = useMemo(() => {
    const groups = new Map<string, Track[]>();
    for (const track of visible) {
      const key = (track.category ?? "").trim() || "Unfiled";
      const list = groups.get(key);
      if (list) list.push(track);
      else groups.set(key, [track]);
    }
    return [...groups.entries()].sort((left, right) => left[0].localeCompare(right[0]));
  }, [visible]);

  /** Every artist in the library, regardless of the current filter. */
  const artistDirectory = useMemo(() => {
    const groups = new Map<string, Track[]>();
    for (const track of tracks) {
      const key = (track.channel ?? "").trim() || "Unknown artist";
      const list = groups.get(key);
      if (list) list.push(track);
      else groups.set(key, [track]);
    }
    return [...groups.entries()].sort(
      (left, right) => right[1].length - left[1].length || left[0].localeCompare(right[0]),
    );
  }, [tracks]);


  const artistHits = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (urlLike || !needle) return [] as { name: string; count: number; avatar: string | null }[];
    return artistDirectory
      .filter(([name]) => name.toLowerCase().includes(needle))
      .slice(0, 6)
      .map(([name, items]) => ({
        name,
        count: items.length,
        avatar: artistAvatar(name),
      }));
  }, [artistDirectory, query, urlLike, artistAvatar]);

  const readyTracks = useMemo(() => tracks.filter((t) => t.status === "ready"), [tracks]);
  const liveTracks = useMemo(
    () => tracks.filter((t) => t.status === "pending" || t.status === "processing"),
    [tracks],
  );

  /** Files only (the footer counts what is on this PC). */
  const savedCount = useMemo(() => readyTracks.filter((track) => !track.stream).length, [readyTracks]);
  const streamCount = useMemo(() => readyTracks.filter((track) => track.stream).length, [readyTracks]);

  const totalSize = useMemo(
    () => readyTracks.reduce((sum, track) => sum + (track.size ?? 0), 0),
    [readyTracks],
  );

  const allTags = useMemo(() => {
    const found = new Set<string>();
    for (const item of library) {
      for (const tag of item.tags ?? []) found.add(tag);
    }
    return [...found].sort((left, right) => left.localeCompare(right));
  }, [library]);

  const toggleTag = useCallback(
    (track: Track, tag: string) => {
      const key = tag.trim().toLowerCase();
      if (!key || !track.path) return;
      const next = libraryRef.current.map((item) => {
        if (item.path !== track.path) return item;
        const current = item.tags ?? [];
        return {
          ...item,
          tags: current.includes(key)
            ? current.filter((entry) => entry !== key)
            : [...current, key],
        };
      });
      setLibrary(next);
      persist(next, playlistsRef.current);
    },
    [persist],
  );

  const videoCount = useMemo(
    () => readyTracks.filter((track) => track.mode === "mp4").length,
    [readyTracks],
  );
  const audioCount = useMemo(
    () => readyTracks.filter((track) => track.mode === "mp3").length,
    [readyTracks],
  );

  const others = useMemo(
    () => readyTracks.filter((track) => track.path !== player.track?.path),
    [readyTracks, player.track?.path],
  );

  // ---- actions -------------------------------------------------------------
  // What a one-off play continues with when the track ends: the list on screen.
  const visibleRef = useRef<Track[]>([]);
  visibleRef.current = visible;
  const readyTracksRef = useRef<Track[]>([]);
  readyTracksRef.current = readyTracks;

  const play = useCallback(
    (track: Track, context?: Track[]) => {
      if (track.status !== "ready") return;
      if (track.stream && !track.stream.available) {
        notify(track.stream.note ?? "This item can't be played right now.");
        return;
      }
      if (track.missing) {
        if (track.url) void queueDownload(track.url, track.mode);
        return;
      }
      if (!track.path) return;
      if (player.track?.path === track.path) {
        setView({ kind: "player" });
        return;
      }
      const shown = visibleRef.current;
      const list =
        context ??
        (shown.some((entry) => entry.path === track.path)
          ? shown
          : track.stream
            ? linkPlayerRef.current.tracks
            : readyTracksRef.current);
      loadTrack(track, { context: list });
      setView({ kind: "player" });
    },
    [player.track?.path, loadTrack, queueDownload, notify],
  );

  const createPlaylist = useCallback(
    (name: string) => {
      const playlist: Playlist = {
        id: `pl-${Date.now().toString(36)}`,
        name: name.trim(),
        createdAt: Date.now(),
        paths: [],
      };
      setPlaylists((current) => {
        const next = [...current, playlist];
        persist(libraryRef.current, next);
        return next;
      });
      return playlist.id;
    },
    [persist],
  );

  const createPlaylistWithTrack = useCallback(
    (track: Track, name: string) => {
      if (!track.path) return;
      const playlist: Playlist = {
        id: `pl-${Date.now().toString(36)}`,
        name: name.trim(),
        createdAt: Date.now(),
        paths: [track.path],
      };
      setPlaylists((current) => {
        const next = [...current, playlist];
        persist(libraryRef.current, next);
        return next;
      });
    },
    [persist],
  );

  const addToPlaylist = useCallback(
    (playlistId: string, path: string) => {
      setPlaylists((current) => {
        const next = current.map((playlist) =>
          playlist.id === playlistId && !playlist.paths.includes(path)
            ? { ...playlist, paths: [...playlist.paths, path] }
            : playlist,
        );
        persist(libraryRef.current, next);
        return next;
      });
    },
    [persist],
  );

  /** Takes an item out of the add-on's list and out of every playlist. */
  const removeStream = useCallback(
    async (track: Track) => {
      const ref = track.path;
      try {
        await linkPlayerRef.current.remove(track);
      } catch (cause) {
        notify(String(cause));
        return;
      }
      if (ref) {
        const nextPlaylists = playlistsRef.current.map((playlist) =>
          playlist.paths.includes(ref)
            ? { ...playlist, paths: playlist.paths.filter((entry) => entry !== ref) }
            : playlist,
        );
        playlistsRef.current = nextPlaylists;
        setPlaylists(nextPlaylists);
        persist(libraryRef.current, nextPlaylists);
      }
      if (ref && player.track?.path === ref) {
        unload();
        setView({ kind: "library" });
      }
      notify(`Removed “${track.title}” from streaming`);
    },
    [notify, persist, player.track?.path, unload],
  );

  const removeTrack = useCallback(
    (track: Track) => {
      if (track.stream) {
        void removeStream(track);
        return;
      }
      const path = track.path;
      const nextLibrary = path
        ? libraryRef.current.filter((item) => item.path !== path)
        : libraryRef.current;
      const nextPlaylists = path
        ? playlistsRef.current.map((playlist) => ({
            ...playlist,
            paths: playlist.paths.filter((entry) => entry !== path),
          }))
        : playlistsRef.current;

      setLibrary(nextLibrary);
      setPlaylists(nextPlaylists);
      persist(nextLibrary, nextPlaylists);

      if (path) void api.deleteFile(path).catch(() => undefined);
      if (path && player.track?.path === path) {
        unload();
        setView({ kind: "library" });
      }
    },
    [persist, player.track?.path, unload, removeStream],
  );

  const removeFromPlaylist = useCallback(
    (playlistId: string, path: string) => {
      setPlaylists((current) => {
        const next = current.map((playlist) =>
          playlist.id === playlistId
            ? { ...playlist, paths: playlist.paths.filter((entry) => entry !== path) }
            : playlist,
        );
        persist(libraryRef.current, next);
        return next;
      });
    },
    [persist],
  );

  const renamePlaylist = useCallback(
    (playlistId: string, name: string) => {
      setPlaylists((current) => {
        const next = current.map((playlist) =>
          playlist.id === playlistId ? { ...playlist, name } : playlist,
        );
        persist(libraryRef.current, next);
        return next;
      });
    },
    [persist],
  );

  const deletePlaylist = useCallback(
    (playlistId: string) => {
      setPlaylists((current) => {
        const next = current.filter((playlist) => playlist.id !== playlistId);
        persist(libraryRef.current, next);
        return next;
      });
      setView({ kind: "library" });
    },
    [persist],
  );

  const playPlaylistTrack = useCallback(
    (queue: Track[], track: Track, label: string) => {
      if (track.status !== "ready" || !track.path) return;
      if (track.stream && !track.stream.available) {
        notify(track.stream.note ?? "This item can't be played right now.");
        return;
      }
      loadTrack(track, { queue, label });
      setView({ kind: "player" });
    },
    [loadTrack, notify],
  );

  // ---- streaming (link-player add-on) ---------------------------------------
  /** Adds a pasted link to the add-on's list and plays it right away. */
  const streamLink = useCallback(
    async (url: string) => {
      notify("Opening the link…");
      try {
        const track = await linkPlayerRef.current.add(url);
        if (!track.stream?.available) {
          notify(track.stream?.note ?? "This link can't be played.");
          return;
        }
        const others = linkPlayerRef.current.tracks.filter((entry) => entry.key !== track.key);
        loadTrack(track, { context: [track, ...others] });
        setView({ kind: "player" });
      } catch (cause) {
        notify(String(cause));
      }
    },
    [loadTrack, notify],
  );

  /** "Keep offline": downloads a streamed item as MP3; finishDownload swaps the refs. */
  const keepOffline = useCallback(
    (track: Track) => {
      if (!track.url || !track.path) return;
      if (pendingRef.current.some((row) => row.streamRef === track.path)) {
        notify("Already saving that one");
        return;
      }
      queueDownload(track.url, "mp3", addMode === "mp3" ? addQuality : "320", undefined, undefined, {
        streamRef: track.path,
        title: track.title,
        channel: track.channel,
        thumbnail: track.thumbnail,
        duration: track.duration,
        prefetched: true,
      });
      notify(`Saving “${track.title}” as MP3`);
    },
    [addMode, addQuality, notify, queueDownload],
  );

  // Media errors on a streamed item: ask the add-on for a fresh address and try once
  // more from the same spot; after that, skip to the next item.
  const retriedRef = useRef<string | null>(null);
  const playerRef = useRef(player);
  playerRef.current = player;
  const mediaHandlers = {
    ...handlers,
    onPlaying: () => {
      handlers.onPlaying();
      retriedRef.current = null;
    },
    onError: () => {
      const current = playerRef.current;
      const track = current.track;
      if (!track?.stream || !track.src) {
        handlers.onError();
        return;
      }
      const media = mediaRef.current;
      if (media && retriedRef.current !== track.key) {
        retriedRef.current = track.key;
        const at = media.currentTime || 0;
        void linkPlayerRef.current
          .prefetch(track, true)
          .catch(() => undefined)
          .finally(() => {
            if (playerRef.current.track?.key !== track.key || !track.src) return;
            const resume = () => {
              media.removeEventListener("loadedmetadata", resume);
              if (at > 0) media.currentTime = at;
              void media.play().catch(() => undefined);
            };
            media.addEventListener("loadedmetadata", resume);
            media.src = track.src;
            media.load();
          });
        return;
      }
      void linkPlayerRef.current.refresh();
      if (peekNext(current)) {
        notify(`Couldn't play “${track.title}”, skipped it`);
        next();
      } else {
        notify(`Couldn't play “${track.title}”`);
      }
    },
  };

  // Warm up the next item while the current one has about 15 seconds left.
  const prefetchedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!player.track || !player.duration || player.duration - player.current > 15) return;
    const upcoming = peekNext(player);
    if (!upcoming?.stream) return;
    const mark = `${player.track.key}>${upcoming.key}`;
    if (prefetchedRef.current === mark) return;
    prefetchedRef.current = mark;
    void linkPlayerRef.current.prefetch(upcoming).catch(() => undefined);
  }, [player, peekNext]);


  const reveal = useCallback(
    async (path: string) => {
      if (!path) return;
      try {
        await api.reveal(path);
        notify("Opened in Explorer");
      } catch (error) {
        notify(typeof error === "string" ? error : "Could not open that folder.");
      }
    },
    [notify],
  );


  // ---- "Save playlist" panel -----------------------------------------------
  const [sheet, setSheet] = useState<{ url: string; info: PlaylistInfo | null; error: string | null } | null>(
    null,
  );
  /** Listed playlists by link, so the "Save all" hint and the panel share one yt-dlp call. */
  const playlistCacheRef = useRef<Map<string, { at: number; promise: Promise<PlaylistInfo> }>>(new Map());

  const loadPlaylist = useCallback((url: string) => {
    const cache = playlistCacheRef.current;
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.promise;
    const promise = api.playlistInfo(url);
    cache.set(url, { at: Date.now(), promise });
    promise.catch(() => cache.delete(url));
    return promise;
  }, []);

  const openPlaylistSheet = useCallback(
    (url: string) => {
      setSheet({ url, info: null, error: null });
      loadPlaylist(url).then(
        (info) => setSheet((current) => (current?.url === url ? { ...current, info } : current)),
        (cause) =>
          setSheet((current) =>
            current?.url === url ? { ...current, error: String(cause) || "Could not open that playlist." } : current,
          ),
      );
    },
    [loadPlaylist],
  );
  openPlaylistRef.current = openPlaylistSheet;

  /** Library copies of a playlist entry: same link, or the same id in the link or file name. */
  const libraryMatches = useCallback(
    (entry: PlaylistEntry): LibraryItem[] =>
      library.filter(
        (item) =>
          item.size !== null &&
          ((entry.url !== null && item.url === entry.url) ||
            (entry.id !== null && (youtubeIdOf(item) === entry.id || item.path.includes(`[${entry.id}]`)))),
      ),
    [library],
  );

  /** The library copy of a playlist entry, preferring the requested format. */
  const findInLibrary = useCallback(
    (entry: PlaylistEntry, mode: Mode): LibraryItem | null => {
      const matches = libraryMatches(entry);
      return matches.find((item) => item.mode === mode) ?? matches[0] ?? null;
    },
    [libraryMatches],
  );

  const startPlaylistBatch = useCallback(
    (request: PlaylistSaveRequest, phoneId?: string) => {
      if (!ready) {
        setEngineError("The download engine is still starting up.");
        return;
      }
      const batchId = `batch-${Date.now().toString(36)}`;
      // Source positions of everything from this playlist the library has, so new items
      // also land in order next to ones an existing playlist got from an earlier save.
      const positions = new Map<string, number>();
      for (const entry of request.info.entries) {
        for (const item of libraryMatches(entry)) positions.set(item.path, entry.index);
      }
      const owned: { path: string; index: number }[] = [];
      const fresh: PlaylistEntry[] = [];
      for (const entry of request.entries) {
        const hit = findInLibrary(entry, request.mode);
        if (hit) {
          owned.push({ path: hit.path, index: entry.index });
          positions.set(hit.path, entry.index);
        } else if (entry.url) {
          fresh.push(entry);
        }
      }

      // The Frequency playlist exists right away, with what the library already has.
      let playlistId: string | null = null;
      let name = request.info.title;
      if (request.playlist) {
        name = request.playlist.name;
        const existingId = request.playlist.existingId;
        let lists = playlistsRef.current;
        const target = existingId ? lists.find((playlist) => playlist.id === existingId) : undefined;
        if (existingId && target) {
          playlistId = existingId;
          name = target.name;
          lists = lists.map((playlist) =>
            playlist.id === existingId
              ? {
                  ...playlist,
                  paths: owned.reduce(
                    (paths, own) =>
                      paths.includes(own.path) ? paths : placeInPlaylist(paths, own.path, own.index, positions),
                    playlist.paths,
                  ),
                }
              : playlist,
          );
        } else {
          playlistId = `pl-${Date.now().toString(36)}`;
          lists = [
            ...lists,
            { id: playlistId, name, createdAt: Date.now(), paths: [...new Set(owned.map((own) => own.path))] },
          ];
        }
        playlistsRef.current = lists;
        setPlaylists(lists);
        persist(libraryRef.current, lists);
      }

      const now = Date.now();
      const rows: PendingDownload[] = fresh.map((entry) => ({
        id: `local-${now.toString(36)}-${entry.index}-${Math.random().toString(36).slice(2, 6)}`,
        jobId: null,
        url: entry.url as string,
        mode: request.mode,
        quality: request.quality,
        status: "queued",
        percent: null,
        title: cleanTitle(entry.title),
        channel: entry.channel ?? request.info.uploader,
        channelUrl: entry.channelUrl,
        thumbnail: entry.thumbnail,
        duration: entry.duration,
        error: null,
        createdAt: now,
        prefetched: true,
        batchId,
        batchIndex: entry.index,
      }));

      const batch: PlaylistBatch = {
        id: batchId,
        name,
        playlistId,
        total: rows.length,
        done: 0,
        failed: 0,
        skipped: 0,
        inLibrary: owned.length,
        unavailable: request.info.entries.filter((entry) => !entry.available).length,
        positions,
      };
      // The phone's batches leave a panel someone has open on the PC alone.
      if (!phoneId) setSheet(null);
      batchesRef.current.set(batchId, batch);
      if (phoneId) phoneJobsRef.current.set(phoneId, { kind: "batch", batchId });
      if (rows.length === 0) {
        endBatch(batch);
        return;
      }
      touchBatches();
      setPending((current) => [...rows, ...current]);
    },
    [ready, findInLibrary, libraryMatches, persist, endBatch, touchBatches],
  );

  /**
   * "Stream all" in the playlist panel: the chosen entries go into the add-on's list
   * (with the details the listing already has, so nothing waits for yt-dlp) and, when
   * asked, into a Frequency playlist in their original order.
   */
  const streamPlaylist = useCallback(
    async (request: PlaylistSaveRequest, fromPhone = false) => {
      if (!fromPhone) setSheet(null);
      const entries = request.entries.filter((entry) => entry.available && entry.url);
      if (entries.length === 0) return { added: 0, failed: 0, name: null as string | null };
      notify(`Adding ${entries.length} ${entries.length === 1 ? "item" : "items"} to streaming…`);
      const refs: (string | null)[] = entries.map(() => null);
      let failed = 0;
      let cursor = 0;
      const worker = async () => {
        while (cursor < entries.length) {
          const index = cursor++;
          const entry = entries[index];
          try {
            const track = await linkPlayerRef.current.add(entry.url as string, {
              title: entry.title,
              channel: entry.channel ?? request.info.uploader,
              thumbnail: entry.thumbnail,
              duration: entry.duration,
            });
            refs[index] = track.path;
          } catch {
            failed += 1;
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      const added = refs.filter((ref): ref is string => Boolean(ref));

      let name: string | null = null;
      if (request.playlist && added.length > 0) {
        name = request.playlist.name;
        const existingId = request.playlist.existingId;
        let lists = playlistsRef.current;
        const target = existingId ? lists.find((playlist) => playlist.id === existingId) : undefined;
        if (target) {
          name = target.name;
          lists = lists.map((playlist) =>
            playlist.id === target.id
              ? { ...playlist, paths: [...playlist.paths, ...added.filter((ref) => !playlist.paths.includes(ref))] }
              : playlist,
          );
        } else {
          lists = [...lists, { id: `pl-${Date.now().toString(36)}`, name, createdAt: Date.now(), paths: added }];
        }
        playlistsRef.current = lists;
        setPlaylists(lists);
        persist(libraryRef.current, lists);
      }
      const parts = [`${added.length} added to streaming`];
      if (name) parts.push(`playlist “${name}”`);
      if (failed) parts.push(`${failed} failed`);
      notify(parts.join(" · "));
      return { added: added.length, failed, name };
    },
    [notify, persist],
  );

  // ---- links sent from the phone ---------------------------------------------
  // The phone page (src-tauri/phone) posts a link; the phone server hands it over as
  // `phone://send`. It runs through the same paths as a link pasted into the title
  // bar, with the phone's Save/Stream and format choice, without changing the title
  // bar's own toggles. Progress goes back with `reportPhone`.

  /** A playlist with the panel's defaults: every available entry, a playlist named after it. */
  const phoneRequest = useCallback((info: PlaylistInfo, mode: Mode, quality: string): PlaylistSaveRequest => {
    const name = info.title.trim() || "Playlist";
    const existing = playlistsRef.current.find(
      (playlist) => playlist.name.trim().toLowerCase() === name.toLowerCase(),
    );
    return {
      info,
      entries: info.entries.filter((entry) => entry.available),
      mode,
      quality,
      playlist: { name, existingId: existing?.id ?? null },
    };
  }, []);

  const phoneSavePlaylist = useCallback(
    async (url: string, phoneId: string, mode: Mode, quality: string) => {
      phoneJobsRef.current.set(phoneId, { kind: "listing" });
      reportPhone({ id: phoneId, status: "saving" });
      try {
        const info = await loadPlaylist(url);
        notify(`Added from your phone: “${info.title}”`);
        reportPhone({ id: phoneId, status: "saving", title: info.title });
        startPlaylistBatch(phoneRequest(info, mode, quality), phoneId);
      } catch (cause) {
        reportPhone({ id: phoneId, status: "failed", error: String(cause) || "Could not open that playlist." });
      }
    },
    [loadPlaylist, notify, phoneRequest, reportPhone, startPlaylistBatch],
  );
  phonePlaylistRef.current = (url, phoneId, mode, quality) => void phoneSavePlaylist(url, phoneId, mode, quality);

  /** Stream: into the add-on's list (a playlist: "Stream all"), without playing it here. */
  const phoneStream = useCallback(
    async (url: string, phoneId: string) => {
      phoneJobsRef.current.set(phoneId, { kind: "stream" });
      reportPhone({ id: phoneId, status: "processing" });
      try {
        if (classifyLink(url).kind === "playlist") {
          const info = await loadPlaylist(url);
          reportPhone({ id: phoneId, status: "processing", title: info.title });
          notify(`Added from your phone: “${info.title}”`);
          const request = phoneRequest(info, addMode, addQuality);
          const result = await streamPlaylist(request, true);
          reportPhone({
            id: phoneId,
            status: result.added > 0 ? "added" : "failed",
            title: info.title,
            error: result.added > 0 ? (result.failed ? `${result.failed} failed` : null) : "Nothing could be added.",
            playlist: { name: result.name ?? info.title, done: result.added, total: request.entries.length },
          });
          return;
        }
        const track = await linkPlayerRef.current.add(url);
        if (!track.stream?.available) {
          reportPhone({
            id: phoneId,
            status: "failed",
            title: track.title,
            error: track.stream?.note ?? "This link can't be played.",
          });
          return;
        }
        notify(`Added from your phone: “${track.title}”`);
        reportPhone({ id: phoneId, status: "added", title: track.title });
      } catch (cause) {
        reportPhone({ id: phoneId, status: "failed", error: String(cause) || "The link could not be added." });
      }
    },
    [addMode, addQuality, loadPlaylist, notify, phoneRequest, reportPhone, streamPlaylist],
  );

  useTauriEvent<PhoneSend>("phone://send", (request) => {
    const fail = (error: string) => reportPhone({ id: request.id, status: "failed", error });
    if (request.action === "stream") {
      if (!linkPlayerRef.current.addonId) {
        fail("Streaming isn't available on the PC right now.");
        return;
      }
      void phoneStream(request.url, request.id);
      return;
    }
    if (!ready) {
      fail("The download engine on the PC is still starting up. Try again in a moment.");
      return;
    }
    // Same branching as Enter in the title bar, with the phone's format and quality.
    if (classifyLink(request.url).kind === "playlist") {
      void phoneSavePlaylist(request.url, request.id, request.mode, request.quality);
      return;
    }
    phoneJobsRef.current.set(request.id, { kind: "single", seen: false });
    queueDownload(request.url, request.mode, request.quality, undefined, undefined, { phoneId: request.id });
  });

  // The phone's "Add" tab starts from the title bar's choices.
  const ffmpegReady = env ? Boolean(env.ffmpeg) : null;
  useEffect(() => {
    if (ffmpegReady === null) return;
    void api
      .phoneSetSendDefaults({
        action: streamingOn ? linkMode : "save",
        mode: addMode,
        quality: addQuality,
        formats: ffmpegReady ? ["mp4", "mp3"] : ["mp4"],
        mp4: MP4_QUALITIES,
        mp3: MP3_QUALITIES,
      })
      .catch(() => undefined);
  }, [ffmpegReady, streamingOn, linkMode, addMode, addQuality]);

  const cancelBatch = useCallback(
    (batchId: string) => {
      const batch = batchesRef.current.get(batchId);
      if (!batch) return;
      const rows = pendingRef.current.filter((row) => row.batchId === batchId && !settledRef.current.has(row.id));
      for (const row of rows) {
        settledRef.current.add(row.id);
        if (row.jobId) {
          void api.cancel(row.jobId).catch(() => undefined);
          jobLocalRef.current.delete(row.jobId);
        }
      }
      batch.skipped += rows.length;
      setPending((current) => current.filter((row) => row.batchId !== batchId));
      endBatch(batch, true);
    },
    [endBatch],
  );

  // "Part of a playlist — Save all (N)" next to the search box, for an item opened
  // from a playlist. It stays a while after Enter so the single save is not blocked.
  const [playlistHint, setPlaylistHint] = useState<{ url: string; count: number | null } | null>(null);
  const linkKind = useMemo(() => (urlLike ? classifyLink(query.trim()) : null), [query, urlLike]);

  useEffect(() => {
    const text = query.trim();
    if (linkKind?.kind === "item-in-playlist") {
      setPlaylistHint((current) => (current?.url === text ? current : { url: text, count: null }));
      const timer = window.setTimeout(() => {
        loadPlaylist(text).then(
          (info) =>
            setPlaylistHint((current) => (current?.url === text ? { ...current, count: info.count } : current)),
          () => setPlaylistHint((current) => (current?.url === text ? null : current)),
        );
      }, 350);
      return () => window.clearTimeout(timer);
    }
    if (text) {
      setPlaylistHint(null);
      return;
    }
    const timer = window.setTimeout(() => setPlaylistHint(null), 20_000);
    return () => window.clearTimeout(timer);
  }, [query, linkKind, loadPlaylist]);

  const batchProgress = useCallback(
    (batch: PlaylistBatch) => {
      if (batch.total === 0) return 100;
      const running = pending
        .filter((row) => row.batchId === batch.id)
        .reduce((sum, row) => sum + (row.status === "processing" ? 1 : (row.percent ?? 0) / 100), 0);
      const settled = batch.done + batch.failed + batch.skipped;
      return Math.min(100, ((settled + running) / batch.total) * 100);
    },
    [pending],
  );

  // "Save playlist" batches sent from the phone: overall progress and counts.
  useEffect(() => {
    for (const [phoneId, job] of phoneJobsRef.current) {
      if (job.kind !== "batch") continue;
      const batch = batchesRef.current.get(job.batchId);
      if (!batch) continue;
      reportPhone({
        id: phoneId,
        status: "saving",
        title: batch.name,
        percent: Math.floor(batchProgress(batch)),
        playlist: { name: batch.name, done: batch.done + batch.inLibrary, total: batch.total + batch.inLibrary },
      });
    }
  }, [batchView, batchProgress, reportPhone]);

  const focusAddBar = useCallback(() => {
    setSidebarOpen(true);
    setView({ kind: "library" });
    searchInputRef.current?.focus();
  }, []);

  const stopPlayback = useCallback(() => {
    unload();
    setView({ kind: "library" });
  }, [unload]);

  // ---- context menus -------------------------------------------------------
  const [menu, setMenu] = useState<MenuRequest | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  /** Sidebar "Rename" opens the playlist and starts editing its name. */
  const [renameRequest, setRenameRequest] = useState<{ id: string; n: number } | null>(null);

  // A rename request only applies while its playlist is open.
  useEffect(() => {
    if (renameRequest && (view.kind !== "playlist" || view.id !== renameRequest.id)) {
      setRenameRequest(null);
    }
  }, [view, renameRequest]);

  const copyLink = useCallback(
    async (url: string) => {
      try {
        await navigator.clipboard.writeText(url);
      } catch {
        const area = document.createElement("textarea");
        area.value = url;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      notify("Link copied");
    },
    [notify],
  );

  const tracksOfPlaylist = resolvePlaylist;

  /**
   * Everything the app can do with one track, as menu items, wired to the same
   * handlers as the row buttons. `playFrom` is how the row itself plays (inside a
   * group or playlist it queues that list).
   */
  const trackMenuItems = useCallback(
    (track: Track, options: { playFrom?: (track: Track) => void; playlistId?: string } = {}) => {
      const items: MenuItem[] = [];
      const sep = (id: string) => items.push({ kind: "separator", id });
      const tidy = () =>
        // No leading, trailing or doubled separators.
        items.filter(
          (item, index, all) =>
            item.kind !== "separator" ||
            (index > 0 && index < all.length - 1 && all[index + 1].kind !== "separator"),
        );

      if (track.stream && track.path) {
        // An item an add-on streams: no file, so no folder, tags or formats.
        const ref = track.path;
        const playable = track.stream.available;
        const url = track.url ?? null;
        if (playable) {
          items.push({
            id: "play",
            label: player.track?.path === ref ? "Show player" : "Play",
            icon: <PlayFilled />,
            onSelect: () => (options.playFrom ?? play)(track),
          });
          if (player.track && player.track.path !== ref) {
            items.push(
              {
                id: "play-next",
                label: "Play next",
                icon: <NextFilled />,
                onSelect: () => {
                  enqueue(track, "next");
                  notify("Plays next");
                },
              },
              {
                id: "queue",
                label: "Add to queue",
                icon: <QueueIcon />,
                onSelect: () => {
                  enqueue(track, "end");
                  notify("Added to the queue");
                },
              },
            );
          }
        }
        sep("s-playlists");
        items.push({
          kind: "submenu",
          id: "playlists",
          label: "Add to playlist",
          icon: <PlusIcon />,
          items: [
            ...playlists.map<MenuItem>((playlist) => ({
              id: `pl-${playlist.id}`,
              label: playlist.name,
              checked: playlist.paths.includes(ref),
              disabled: playlist.paths.includes(ref),
              onSelect: () => {
                addToPlaylist(playlist.id, ref);
                notify(`Added to ${playlist.name}`);
              },
            })),
            ...(playlists.length ? [{ kind: "separator", id: "pl-sep" } as MenuItem] : []),
            {
              kind: "input",
              id: "pl-new",
              placeholder: "New playlist…",
              icon: <PlusIcon />,
              onSubmit: (name) => {
                createPlaylistWithTrack(track, name);
                notify(`Added to ${name}`);
              },
            },
          ],
        });
        if (options.playlistId) {
          const playlistId = options.playlistId;
          items.push({
            id: "pl-remove",
            label: "Remove from this playlist",
            icon: <CloseIcon />,
            onSelect: () => removeFromPlaylist(playlistId, ref),
          });
        }
        if (url && playable && streamingOn) {
          const saving = pending.some((row) => row.streamRef === ref);
          items.push({
            id: "keep-offline",
            label: saving ? "Saving offline…" : "Keep offline",
            hint: env?.ffmpeg ? "MP3" : "needs ffmpeg",
            icon: <DownloadIcon />,
            disabled: saving || !env?.ffmpeg,
            onSelect: () => keepOffline(track),
          });
        }
        sep("s-places");
        if (url) {
          items.push(
            {
              id: "open-link",
              label: "Open source link",
              icon: <LinkIcon />,
              onSelect: () => void openUrl(url).catch(() => notify("Could not open the link.")),
            },
            {
              id: "copy-link",
              label: "Copy link",
              icon: <CopyIcon />,
              onSelect: () => void copyLink(url),
            },
          );
        }
        if (streamingOn && track.stream.addonId === linkPlayer.addonId) {
          sep("s-delete");
          items.push({
            id: "remove-stream",
            label: "Remove from streaming",
            icon: <CloudIcon />,
            danger: true,
            confirm: "Click again to remove it",
            onSelect: () => void removeStream(track),
          });
        }
        return tidy();
      }

      const live = track.status === "pending" || track.status === "processing";
      const ready = track.status === "ready" && Boolean(track.path);
      const url = track.url ?? null;

      if (live) {
        items.push({
          id: "cancel",
          label: "Cancel download",
          icon: <CloseIcon />,
          danger: true,
          onSelect: () => cancelDownload(track),
        });
      }

      if (ready && !track.missing) {
        items.push({
          id: "play",
          label: player.track?.path === track.path ? "Show player" : "Play",
          icon: <PlayFilled />,
          onSelect: () => (options.playFrom ?? play)(track),
        });
        if (player.track && player.track.path !== track.path) {
          items.push(
            {
              id: "play-next",
              label: "Play next",
              icon: <NextFilled />,
              onSelect: () => {
                enqueue(track, "next");
                notify("Plays next");
              },
            },
            {
              id: "queue",
              label: "Add to queue",
              icon: <QueueIcon />,
              onSelect: () => {
                enqueue(track, "end");
                notify("Added to the queue");
              },
            },
          );
        }
      } else if (ready && track.missing && url) {
        items.push({
          id: "fetch-missing",
          label: "Download the missing file",
          icon: <DownloadIcon />,
          onSelect: () => play(track),
        });
      }

      if (ready) {
        sep("s-playlists");
        const path = track.path as string;
        items.push({
          kind: "submenu",
          id: "playlists",
          label: "Add to playlist",
          icon: <PlusIcon />,
          items: [
            ...playlists.map<MenuItem>((playlist) => ({
              id: `pl-${playlist.id}`,
              label: playlist.name,
              checked: playlist.paths.includes(path),
              disabled: playlist.paths.includes(path),
              onSelect: () => {
                addToPlaylist(playlist.id, path);
                notify(`Added to ${playlist.name}`);
              },
            })),
            ...(playlists.length ? [{ kind: "separator", id: "pl-sep" } as MenuItem] : []),
            {
              kind: "input",
              id: "pl-new",
              placeholder: "New playlist…",
              icon: <PlusIcon />,
              onSubmit: (name) => {
                createPlaylistWithTrack(track, name);
                notify(`Added to ${name}`);
              },
            },
          ],
        });
        if (options.playlistId) {
          const playlistId = options.playlistId;
          items.push({
            id: "pl-remove",
            label: "Remove from this playlist",
            icon: <CloseIcon />,
            onSelect: () => removeFromPlaylist(playlistId, path),
          });
        }
        items.push({
          kind: "submenu",
          id: "tags",
          label: "Tags",
          icon: <TagIcon />,
          items: [
            ...allTags.map<MenuItem>((tag) => ({
              id: `tag-${tag}`,
              label: tag,
              checked: (track.tags ?? []).includes(tag),
              onSelect: () => toggleTag(track, tag),
            })),
            ...(allTags.length ? [{ kind: "separator", id: "tag-sep" } as MenuItem] : []),
            {
              kind: "input",
              id: "tag-new",
              placeholder: "New tag…",
              icon: <TagIcon />,
              onSubmit: (tag) => toggleTag(track, tag),
            },
          ],
        });

        // Same rules as redownload(): a local MP4 converts to MP3 without a link;
        // anything else needs the saved link. MP3 needs ffmpeg.
        const localMp4 =
          track.mode === "mp4" && /\.(mp4|m4v|mov|webm|mkv)$/i.test(path) && !track.missing;
        const formats = REDOWNLOAD_OPTIONS.filter(
          (option) =>
            (option.mode !== "mp3" || Boolean(env?.ffmpeg)) &&
            (Boolean(url) || (option.mode === "mp3" && localMp4)),
        );
        if (formats.length) {
          items.push({
            kind: "submenu",
            id: "redownload",
            label: "Download again as",
            icon: <SwapIcon />,
            items: formats.map<MenuItem>((option) => ({
              id: `re-${option.mode}-${option.quality}`,
              label: option.hint,
              hint: option.mode === track.mode ? "same format" : "converts",
              onSelect: () => redownload(track, option.mode, option.quality),
            })),
          });
        }
      }

      sep("s-places");
      if (ready && !track.missing) {
        items.push({
          id: "reveal",
          label: "Show in folder",
          icon: <RevealIcon />,
          onSelect: () => void reveal(track.path as string),
        });
      }
      if (url) {
        items.push(
          {
            id: "open-link",
            label: "Open source link",
            icon: <LinkIcon />,
            onSelect: () => void openUrl(url).catch(() => notify("Could not open the link.")),
          },
          {
            id: "copy-link",
            label: "Copy link",
            icon: <CopyIcon />,
            onSelect: () => void copyLink(url),
          },
        );
      }
      const channel = track.channel?.trim();
      if (channel && ready) {
        items.push({
          id: "artist",
          label: `Go to ${channel}`,
          icon: <UserIcon />,
          onSelect: () => {
            setArtistFilter(channel);
            setQuery("");
            setView({ kind: "library" });
          },
        });
      }

      if (ready) {
        sep("s-delete");
        items.push({
          id: "delete",
          label: "Delete from library",
          icon: <TrashIcon />,
          danger: true,
          confirm: "Click again to delete the file",
          onSelect: () => removeTrack(track),
        });
      }

      return tidy();
    },
    [
      addToPlaylist,
      keepOffline,
      linkPlayer.addonId,
      pending,
      removeStream,
      streamingOn,
      allTags,
      cancelDownload,
      copyLink,
      createPlaylistWithTrack,
      enqueue,
      env?.ffmpeg,
      notify,
      play,
      player.track,
      playlists,
      redownload,
      removeFromPlaylist,
      removeTrack,
      reveal,
      toggleTag,
    ],
  );

  /** A row in the list under the player: stays in the same queue/playlist when there is one. */
  const playFromPlayerList = useCallback(
    (track: Track) => {
      if (player.queue.length > 0) {
        playPlaylistTrack(player.queue, track, player.queueLabel ?? "Playlist");
      } else {
        play(track);
      }
    },
    [player.queue, player.queueLabel, playPlaylistTrack, play],
  );

  const openTrackMenu = useCallback(
    (
      event: React.MouseEvent,
      track: Track,
      options?: { playFrom?: (track: Track) => void; playlistId?: string },
    ) => {
      const items = trackMenuItems(track, options);
      if (items.length) setMenu(menuAt(event, items));
      else event.preventDefault();
    },
    [trackMenuItems],
  );

  const openPlaylistMenu = useCallback(
    (event: React.MouseEvent, playlist: Playlist) => {
      const list = tracksOfPlaylist(playlist).filter(
        (track) => !track.missing && track.stream?.available !== false,
      );
      const items: MenuItem[] = [
        {
          id: "play",
          label: "Play",
          icon: <PlayFilled />,
          disabled: list.length === 0,
          onSelect: () => list[0] && playPlaylistTrack(list, list[0], playlist.name),
        },
        {
          id: "open",
          label: "Open",
          icon: <QueueIcon />,
          onSelect: () => setView({ kind: "playlist", id: playlist.id }),
        },
        {
          id: "rename",
          label: "Rename",
          icon: <PencilIcon />,
          onSelect: () => {
            setView({ kind: "playlist", id: playlist.id });
            setRenameRequest((current) => ({ id: playlist.id, n: (current?.n ?? 0) + 1 }));
          },
        },
        { kind: "separator", id: "s-delete" },
        {
          id: "delete",
          label: "Delete playlist",
          icon: <TrashIcon />,
          danger: true,
          confirm: "Click again to delete",
          onSelect: () => deletePlaylist(playlist.id),
        },
      ];
      setMenu(menuAt(event, items));
    },
    [deletePlaylist, playPlaylistTrack, tracksOfPlaylist],
  );

  const updater = useUpdater();

  // What's playing, on the user's Discord profile.
  useDiscordPresence(player, discordEnabled);

  // Desktop overlay while the window sits in the tray or is minimized.
  useMiniPlayer(player, {
    enabled: miniEnabled,
    showVideo: miniVideo,
    mainVideo: videoEnabled,
    toggle: actions.toggle,
    changeVolume: actions.changeVolume,
    toggleMute: actions.toggleMute,
    stop: stopPlayback,
    next: () => next(),
  });

  // Global transport shortcuts, always available while something is loaded.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      if (!player.track) return;
      switch (event.key) {
        case " ":
        case "k":
          event.preventDefault();
          actions.toggle();
          break;
        case "ArrowLeft":
          event.preventDefault();
          actions.skip(-5);
          break;
        case "ArrowRight":
          event.preventDefault();
          actions.skip(5);
          break;
        case "ArrowUp":
          event.preventDefault();
          actions.changeVolume((mediaRef.current?.volume ?? 1) + 0.05);
          break;
        case "ArrowDown":
          event.preventDefault();
          actions.changeVolume((mediaRef.current?.volume ?? 1) - 0.05);
          break;
        case "m":
          actions.toggleMute();
          break;
        case "f":
          if (player.track.mode === "mp4") actions.toggleFullscreen();
          break;
        case "Escape":
          if (view.kind === "player") setView({ kind: "library" });
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [player.track, actions, mediaRef, view]);

  const activeKey = player.track?.key ?? null;

  const libraryView = (
    <div className={`view ${view.kind === "library" ? "" : "is-hidden"}`}>
      <div className="content">
        {engineError ? (
          <div className="alert">
            <span>{engineError}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={prepareEngine}>
              Retry engine
            </button>
          </div>
        ) : null}


        {tracks.length === 0 ? (
          <section className="empty-library">
            <div className="empty-library-art" aria-hidden="true">
              <DownloadIcon size={26} />
            </div>
            <h1>Your library is empty</h1>
            <p>
              Paste a link above and the download starts in the background — a card appears here
              right away, fills up as it downloads, and plays without ever leaving this window.
            </p>
          </section>
        ) : (
          <>


            {(!query || urlLike) && readyTracks.length > 0 ? (
              <section className="section">
                <h2 className="section-title">{streamingOn ? "Recently added" : "Recently downloaded"}</h2>
                <LibraryGrid
                  tracks={readyTracks.slice(0, 6)}
                  activeKey={activeKey}
                  onPlay={play}
                  onRowMenu={openTrackMenu}
                  onReveal={reveal}
                  onCancel={cancelDownload}
                />
              </section>
            ) : null}

            <section className="section">
              <div className="section-head">
                <h2 className="section-title">
                  {query.trim() && !urlLike
                    ? `Results for “${query.trim()}”`
                    : filter === "streaming"
                      ? "Streaming"
                      : streamingOn
                        ? "Your library"
                        : "All downloads"}
                </h2>

                {artistFilter ? (
                  <button
                    type="button"
                    className="artist-chip"
                    onClick={() => setArtistFilter(null)}
                    title="Clear artist filter"
                  >
                    Artist: {artistFilter}
                    <span aria-hidden="true">×</span>
                  </button>
                ) : null}
                {groupByArtist ? (
                  <button
                    type="button"
                    className="btn btn-quiet btn-sm"
                    onClick={() => void syncArtistPhotos()}
                    disabled={syncingPhotos}
                  >
                    {syncingPhotos ? "Syncing…" : "Sync photos"}
                  </button>
                ) : null}
                {visible.length > 0 ? (
                  <div className="lib-seg">
                    <button
                      type="button"
                      className={`lib-seg-btn ${groupBy === "tracks" ? "is-on" : ""}`}
                      onClick={() => setGroupBy("tracks")}
                    >
                      Tracks
                    </button>
                    <button
                      type="button"
                      className={`lib-seg-btn ${groupBy === "artists" ? "is-on" : ""}`}
                      onClick={() => setGroupBy("artists")}
                    >
                      Artists
                    </button>
                    <button
                      type="button"
                      className={`lib-seg-btn ${groupBy === "folder" ? "is-on" : ""}`}
                      onClick={() => setGroupBy("folder")}
                    >
                      Folders
                    </button>
                  </div>
                ) : null}
              </div>
              {visible.length === 0 ? (
                <p className="empty-inline">Nothing here matches that search.</p>
              ) : groupByFolder ? (
                <>
                  {folderGroups.map(([folder, tracks]) => (
                    <section className="artist-group" key={folder}>
                      <header className="artist-head">
                        <span className="folder-badge">
                          <FolderIcon size={20} />
                        </span>
                        <div className="artist-meta">
                          <h3 className="artist-name">{folder}</h3>
                          <span className="artist-sub">
                            {tracks.length} {tracks.length === 1 ? "track" : "tracks"}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-accent btn-sm"
                          onClick={() => playPlaylistTrack(tracks, tracks[0], folder)}
                        >
                          Play
                        </button>
                      </header>
                      <LibraryTable
                        tracks={tracks}
                        activeKey={activeKey}
                        onPlay={(track) => playPlaylistTrack(tracks, track, folder)}
                        onRowMenu={(event, track) =>
                          openTrackMenu(event, track, {
                            playFrom: (entry) => playPlaylistTrack(tracks, entry, folder),
                          })
                        }
                        onReveal={reveal}
                        onCancel={cancelDownload}
                        onDelete={removeTrack}
                        allTags={allTags}
                        onToggleTag={toggleTag}
                        onRedownload={redownload}
                        selectMode={selectMode}
                        onBulkConvertMp3={convertMany}
                        onExitSelect={() => setSelectMode(false)}
                        playlists={playlists}
                        onAddToPlaylist={(track, playlistId) =>
                          track.path && addToPlaylist(playlistId, track.path)
                        }
                        onCreatePlaylistWithTrack={(track, name) =>
                          createPlaylistWithTrack(track, name)
                        }
                      />
                    </section>
                  ))}
                </>
              ) : groupByArtist ? (
                <>
                  {artistGroups.map(([artist, tracks]) => (
                    <section className="artist-group" key={artist}>
                      <header className="artist-head">
                        <ArtistAvatar name={artist} avatar={artistAvatar(artist)} size={44} />
                        <div className="artist-meta">
                          <h3 className="artist-name">{artist}</h3>
                          <span className="artist-sub">
                            {tracks.length} {tracks.length === 1 ? "track" : "tracks"}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-accent btn-sm"
                          onClick={() => playPlaylistTrack(tracks, tracks[0], artist)}
                        >
                          Play
                        </button>
                      </header>
                      <LibraryTable
                        tracks={tracks}
                        activeKey={activeKey}
                        onPlay={(track) => playPlaylistTrack(tracks, track, artist)}
                        onRowMenu={(event, track) =>
                          openTrackMenu(event, track, {
                            playFrom: (entry) => playPlaylistTrack(tracks, entry, artist),
                          })
                        }
                        onReveal={reveal}
                        onCancel={cancelDownload}
                        onDelete={removeTrack}
                        allTags={allTags}
                        onToggleTag={toggleTag}
                        onRedownload={redownload}
                        selectMode={selectMode}
                        onBulkConvertMp3={convertMany}
                        onExitSelect={() => setSelectMode(false)}
                        playlists={playlists}
                        onAddToPlaylist={(track, playlistId) =>
                          track.path && addToPlaylist(playlistId, track.path)
                        }
                        onCreatePlaylistWithTrack={(track, name) =>
                          createPlaylistWithTrack(track, name)
                        }
                      />
                    </section>
                  ))}
                </>
              ) : (
                <LibraryTable
                  tracks={visible}
                  activeKey={activeKey}
                  onPlay={play}
                  onRowMenu={openTrackMenu}
                  onReveal={reveal}
                  onCancel={cancelDownload}
                  onDelete={removeTrack}
                  allTags={allTags}
                  onToggleTag={toggleTag}
                  onRedownload={redownload}
                  selectMode={selectMode}
                  onBulkConvertMp3={convertMany}
                  onExitSelect={() => setSelectMode(false)}
                  playlists={playlists}
                  onAddToPlaylist={(track, playlistId) =>
                    track.path && addToPlaylist(playlistId, track.path)
                  }
                  onCreatePlaylistWithTrack={(track, name) => createPlaylistWithTrack(track, name)}
                />
              )}
            </section>

            {savedCount > 0 ? (
              <p className="library-foot">
                {savedCount} {savedCount === 1 ? "file" : "files"} ·{" "}
                {formatBytes(totalSize)} in {env?.downloadDir ?? "your download folder"}
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );

  return (
    <div className="app">
      <TitleBar
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((open) => !open)}
        query={query}
        onQuery={setQuery}
        urlLike={urlLike}
        artistHits={artistHits}
        onSettings={() => setView({ kind: "settings" })}
        onPickArtist={(name) => {
          setArtistFilter(name);
          setQuery("");
          setView({ kind: "library" });
        }}
        onDownloadUrl={(url) => {
          if (classifyLink(url).kind === "playlist") openPlaylistSheet(url);
          else if (streamingOn && linkMode === "stream") void streamLink(url);
          else queueDownload(url);
          setQuery("");
        }}
        linkMode={streamingOn ? { value: linkMode, onChange: setLinkMode, quality: linkPlayer.quality } : null}
        playlistLink={linkKind?.kind === "playlist"}
        playlistHint={
          playlistHint && (!query.trim() || query.trim() === playlistHint.url) ? playlistHint : null
        }
        onSaveAll={() => {
          if (!playlistHint) return;
          openPlaylistSheet(playlistHint.url);
          setPlaylistHint(null);
          setQuery("");
        }}
        onDismissHint={() => setPlaylistHint(null)}
        mode={addMode}
        onMode={setAddMode}
        quality={addQuality}
        onQuality={setAddQuality}
        ffmpegAvailable={Boolean(env?.ffmpeg)}
        inputRef={searchInputRef}
      />

      <div className={`shell ${sidebarOpen ? "" : "is-collapsed"}`}>
        <Sidebar
          tracks={visible}
          filter={filter}
          onFilter={setFilter}
          activeKey={activeKey}
          onPlay={play}
          onDownload={focusAddBar}
          onHome={() => {
            setArtistFilter(null);
            setView(player.track ? { kind: "player" } : { kind: "library" });
          }}
          homeActive={view.kind === "library"}
          onReveal={reveal}
          onCancel={cancelDownload}
          engineOk={ready}
          engineVersion={env?.ytDlp?.version ?? null}
          ffmpegOk={Boolean(env?.ffmpeg)}
          downloadDir={env?.downloadDir ?? ""}
          activeDownloads={liveTracks.length}
          libraryCount={readyTracks.length}
          librarySize={totalSize}
          videoCount={videoCount}
          audioCount={audioCount}
          missingCount={readyTracks.filter((track) => track.missing).length}
          onRedownloadMissing={() => {
            readyTracks
              .filter((track) => track.missing && track.url)
              .forEach((track) => void queueDownload(track.url!, track.mode, undefined, track.path ?? undefined));
          }}
          playlists={playlists}
          playlistArt={playlistArt}
          activePlaylistId={activePlaylist?.id ?? null}
          onOpenPlaylist={(id) => setView({ kind: "playlist", id })}
          onCreatePlaylist={(name) => createPlaylist(name)}
          onTrackMenu={openTrackMenu}
          onPlaylistMenu={openPlaylistMenu}
          streamCount={streamingOn ? streamCount : null}
        />

        <main className="main">
          {libraryView}
          <div className={`view ${view.kind === "settings" ? "" : "is-hidden"}`}>
            <SettingsView
              firstRun={false}
              mediaDir={settings?.mediaDir ?? null}
              defaultDir={settings?.defaultMediaDir ?? ""}
              onChange={changeMediaDir}
              onReveal={reveal}
              onClose={() => setView({ kind: "library" })}
              sources={sourceInfo}
              onAddSource={addSource}
              onRemoveSource={removeSource}
              onRescan={scanAndMerge}
              scanning={scanning}
              miniPlayer={{
                enabled: miniEnabled,
                video: miniVideo,
                onEnabledChange: setMiniEnabled,
                onVideoChange: setMiniVideo,
              }}
              discord={{
                configured: DISCORD_CONFIGURED,
                enabled: discordEnabled,
                onChange: setDiscordEnabled,
              }}
              updater={updater}
            />
          </div>

          {activePlaylist ? (
            <div className={`view ${view.kind === "playlist" ? "" : "is-hidden"}`}>
              <PlaylistView
                playlist={activePlaylist}
                tracks={playlistTracks}
                artItems={playlistArt(activePlaylist)}
                playlists={playlists}
                activeKey={activeKey}
                onBack={() => setView({ kind: "library" })}
                onPlay={(track) => playPlaylistTrack(playlistTracks, track, activePlaylist.name)}
                onReveal={reveal}
                onCancel={cancelDownload}
                onRemove={(track) =>
                  track.path && removeFromPlaylist(activePlaylist.id, track.path)
                }
                onRename={(name) => renamePlaylist(activePlaylist.id, name)}
                onDelete={() => deletePlaylist(activePlaylist.id)}
                onAddToPlaylist={(track, playlistId) =>
                  track.path && addToPlaylist(playlistId, track.path)
                }
                onCreatePlaylistWithTrack={(track, name) => createPlaylistWithTrack(track, name)}
                onRowMenu={(event, track) =>
                  openTrackMenu(event, track, {
                    playFrom: (entry) =>
                      playPlaylistTrack(playlistTracks, entry, activePlaylist.name),
                    playlistId: activePlaylist.id,
                  })
                }
                renameRequest={renameRequest?.id === activePlaylist.id ? renameRequest.n : 0}
              />
            </div>
          ) : null}

          {player.track ? (
            <div className={`view ${view.kind === "player" ? "" : "is-hidden"}`}>
              <NowPlayingView
                track={player.track}
                others={others}
                mediaRef={mediaRef}
                handlers={mediaHandlers}
                waiting={player.waiting}
                failed={player.failed}
                state={player}
                actions={actions}
                isFullscreen={isFullscreen}
                stageRef={stageRef}
                videoEnabled={videoEnabled}
                ambientEnabled={ambientEnabled}
                onToggleVideo={() => setVideoEnabled((value) => !value)}
                onToggleAmbient={() => setAmbientEnabled((value) => !value)}
                onToggle={actions.toggle}
                onToggleFullscreen={() => void actions.toggleFullscreen()}
                onBack={() => setView({ kind: "library" })}
                onReveal={reveal}

                libraryActions={{
                  playlists,
                  allTags,
                  onAddToPlaylist: (track, playlistId) =>
                    track.path && addToPlaylist(playlistId, track.path),
                  onCreatePlaylistWithTrack: (track, name) => createPlaylistWithTrack(track, name),
                  onToggleTag: toggleTag,
                  onRedownload: redownload,
                  selectMode,
                  onBulkConvertMp3: convertMany,
                  onExitSelect: () => setSelectMode(false),
                }}
                onPlay={playFromPlayerList}
                onRowMenu={(event, track) =>
                  openTrackMenu(event, track, { playFrom: playFromPlayerList })
                }
              />
            </div>
          ) : null}
        </main>
      </div>

      {settings && !settings.mediaDir ? (
        <div className="onb-overlay">
          <SettingsView
            firstRun
            mediaDir={null}
            defaultDir={settings.defaultMediaDir}
            onChange={changeMediaDir}
            onImport={importLibraryFile}
            onReveal={reveal}
            onClose={() => undefined}
          />
        </div>
      ) : null}

      <UpdateBanner updater={updater} />

      {menu ? <ContextMenu key={menu.id} request={menu} onClose={closeMenu} /> : null}

      {conversion ? (
        <div className="convert-badge" role="status" aria-live="polite">
          <span className="convert-spinner" />
          <span className="convert-text">
            Converting {conversion.total > 1 ? `${conversion.done + 1}/${conversion.total} · ` : ""}
            {conversion.title}
          </span>
          <span className="convert-pct">{Math.round(conversion.percent)}%</span>
          <span className="convert-track">
            <span style={{ width: `${Math.round(conversion.percent)}%` }} />
          </span>
        </div>
      ) : null}

      {sheet ? (
        <PlaylistSaveSheet
          key={sheet.url}
          info={sheet.info}
          error={sheet.error}
          defaultMode={addMode}
          defaultQuality={addQuality}
          ffmpegAvailable={Boolean(env?.ffmpeg)}
          playlists={playlists}
          findInLibrary={findInLibrary}
          onClose={() => setSheet(null)}
          onRetry={() => {
            playlistCacheRef.current.delete(sheet.url);
            openPlaylistSheet(sheet.url);
          }}
          onSave={startPlaylistBatch}
          onStream={streamingOn ? (request) => void streamPlaylist(request) : undefined}
        />
      ) : null}

      {batchView.length > 0 ? (
        <div className="batch-stack">
          {batchView.map((batch) => {
            const percent = batchProgress(batch);
            return (
              <div key={batch.id} className="batch-bar" role="status" aria-live="polite">
                <span className="convert-spinner" />
                <span className="batch-text">
                  Saving “{batch.name}”: {batch.done + batch.failed + batch.skipped} / {batch.total}
                </span>
                <button type="button" className="batch-cancel" onClick={() => cancelBatch(batch.id)}>
                  Cancel all
                </button>
                <span className="convert-track">
                  <span style={{ width: `${Math.round(percent)}%` }} />
                </span>
              </div>
            );
          })}
        </div>
      ) : null}

      {toast ? (
        <div className="toast" role="status">
          {toast}
        </div>
      ) : null}

      <PlayerBar
        state={player}
        actions={actions}
        isFullscreen={isFullscreen}
        playerVisible={view.kind === "player"}
        onShow={() => player.track && setView({ kind: "player" })}
        onClose={stopPlayback}
      />
    </div>
  );
}
