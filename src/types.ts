export type Mode = "mp4" | "mp3";

export type LibraryFilter = "all" | "video" | "audio" | "streaming";

export type JobStatus =
  | "starting"
  | "downloading"
  | "processing"
  | "completed"
  | "error"
  | "canceled";

export interface ToolInfo {
  path: string;
  version: string;
}

export interface EnvInfo {
  ytDlp: ToolInfo | null;
  ffmpeg: string | null;
  downloadDir: string;
  platform: string;
}

export interface VideoInfo {
  id: string;
  title: string;
  uploader: string | null;
  channelUrl: string | null;
  duration: number | null;
  thumbnail: string | null;
  webpageUrl: string | null;
  viewCount: number | null;
  uploadDate: string | null;
  heights: number[];
  hasAudioOnly: boolean;
  isLive: boolean;
  /** Set when the link is itself a playlist (album, set, …): its number of entries. */
  playlistCount: number | null;
}

/** One entry of a playlist listed by `playlist_info` (flat, nothing resolved yet). */
export interface PlaylistEntry {
  /** 1-based position in the source playlist. */
  index: number;
  id: string | null;
  url: string | null;
  title: string;
  duration: number | null;
  thumbnail: string | null;
  channel: string | null;
  channelUrl: string | null;
  /** False for private, deleted or otherwise unreachable entries. */
  available: boolean;
}

export interface PlaylistInfo {
  title: string;
  uploader: string | null;
  /** Entries in the source (more than `entries.length` when truncated). */
  count: number;
  entries: PlaylistEntry[];
  truncated: boolean;
  note: string | null;
  webpageUrl: string | null;
}

export interface JobProgress {
  jobId: string;
  status: JobStatus;
  percent: number;
  downloaded: number;
  total: number;
  speed: number | null;
  eta: number | null;
  filePath: string | null;
  fileName: string | null;
  fileSize: number | null;
  message: string | null;
  error: string | null;
}

export interface JobStarted {
  id: string;
  outDir: string;
}

/** Browser context captured by the extension, forwarded to the downloader. */
export interface ScannedFile {
  path: string;
  title: string;
  mode: Mode;
  size: number;
  source: string;
  category: string | null;
  /** From the file's own tags (ID3, MP4 atoms, …), when present. */
  artist?: string | null;
  album?: string | null;
  /** Seconds. */
  duration?: number | null;
  /** Absolute path of the embedded cover, cached by the scanner. */
  cover?: string | null;
}

export interface SourceInfo {
  path: string;
  available: boolean;
  files: number;
}

export interface StreamHeaders {
  referer?: string | null;
  origin?: string | null;
  userAgent?: string | null;
  cookie?: string | null;
}

export interface Settings {
  mediaDir: string | null;
  defaultMediaDir: string;
  sources?: string[];
  phoneEnabled?: boolean;
  remoteEnabled?: boolean;
}

/** A phone connected to "Phone app (anywhere)" right now. */
export interface RemotePhone {
  /** Short form of the phone's endpoint id. */
  id: string;
  /** What the app calls itself ("frequency-remote-android 0.1.0"). */
  client: string;
  /** "none" while the connection is still being set up. */
  path: "direct" | "relay" | "none";
  rttMs: number | null;
  seconds: number;
}

/** "Phone app (anywhere)" (src-tauri/src/phone/remote). */
export interface RemoteStatus {
  enabled: boolean;
  /** Why switching on failed last time. */
  error: string | null;
  /** Show "Remote access is now built in" once (the old add-on was switched off). */
  notice: boolean;
  /** While on: the QR code's link and who is connected. */
  pairing: {
    uri: string;
    nodeId: string;
    name: string;
    relay: string | null;
    /** Reached the relay, so phones can find this PC. */
    online: boolean;
    directAddresses: string[];
    phones: RemotePhone[];
  } | null;
}

/** "Listen on your phone": the LAN server (src-tauri/src/phone). */
export interface PhoneStatus {
  enabled: boolean;
  /** The port actually bound (47800 unless that was taken). */
  port: number | null;
  /** Private IPv4 addresses a phone on the same network can reach, likely one first. */
  addresses: {
    ip: string;
    name: string;
    /** "lan": same Wi-Fi; "tailscale": from anywhere in the user's tailnet. */
    kind: "lan" | "tailscale";
    /** Host for the link: the IP, or the Tailscale MagicDNS name when known. */
    host: string;
  }[];
  /** Private key for `?k=` in the link. */
  urlKey: string;
}

export interface Artist {
  name: string;
  channelUrl: string | null;
  avatar: string | null;
  /** Absolute path of the cached copy inside `<media>/artists`. */
  avatarPath: string | null;
  updatedAt: number;
}

export interface ChannelArt {
  name: string | null;
  avatar: string | null;
  path: string | null;
}

export interface ToolProgress {
  stage: "checking" | "downloading" | "verifying" | "ready" | string;
  percent: number | null;
  message: string;
}

/** A downloaded file in the persistent library. */
export interface LibraryItem {
  id: string;
  path: string;
  title: string;
  channel: string | null;
  mode: Mode;
  size: number | null;
  thumbnail: string | null;
  duration: number | null;
  addedAt: number;
  /** Original link, used to re-download after importing a library.json. */
  url?: string | null;
  /** Channel page of the uploader, for the artist picture. */
  channelUrl?: string | null;
  /** Free-form labels such as "podcast" or "coding". */
  tags?: string[];
  /** Sub-folder inside its source, used to group the library. */
  category?: string | null;
}

/** A user-made playlist; paths reference library tracks. */
export interface Playlist {
  id: string;
  name: string;
  createdAt: number;
  paths: string[];
}

/** Everything stored in library.json next to the media files. */
export interface LibraryDoc {
  version: number;
  items: LibraryItem[];
  playlists: Playlist[];
}

export type TrackStatus = "pending" | "processing" | "error" | "ready";

/** One row/card in the UI: either a finished library item or a live download. */
export interface Track {
  key: string;
  title: string;
  channel: string | null;
  channelUrl?: string | null;
  mode: Mode;
  thumbnail: string | null;
  duration: number | null;
  size: number | null;
  addedAt: number | null;
  path: string | null;
  status: TrackStatus;
  percent: number | null;
  error: string | null;
  jobId: string | null;
  /** True when the library knows this track but the file is not on disk. */
  missing?: boolean;
  url?: string | null;
  tags: string[];
  category?: string | null;
  /** A download waiting for a free slot in the queue. */
  queued?: boolean;
  /** Where the player loads the media from when it isn't the file at `path`. */
  src?: string | null;
  /** Set for items an add-on plays from a link (`path` is then an `addon:` ref). */
  stream?: StreamInfo;
}

/** A link-player item as a track: which add-on plays it, and whether it can. */
export interface StreamInfo {
  addonId: string;
  itemId: string;
  available: boolean;
  note: string | null;
}

/** One item of a `link-player` add-on's list (docs/addons.md). */
export interface LinkItem {
  id: string;
  /** Canonical page link. */
  url: string;
  title: string;
  channel: string | null;
  thumbnail: string | null;
  /** Seconds. */
  duration: number | null;
  addedAt: number;
  available: boolean;
  note: string | null;
}

/** A download in flight — the card exists before the job even starts. */
export interface PendingDownload {
  id: string;
  jobId: string | null;
  url: string;
  mode: Mode;
  quality: string;
  status: "queued" | "fetching" | "starting" | "downloading" | "processing" | "error" | "canceled";
  percent: number | null;
  title: string | null;
  channel: string | null;
  channelUrl?: string | null;
  thumbnail: string | null;
  duration: number | null;
  error: string | null;
  createdAt: number;
  /** Path of the file this download replaces (re-download in another format). */
  replaces?: string | null;
  /** Browser context for streams handed over with headers. */
  headers?: StreamHeaders;
  /** Title, thumbnail etc. are already known (playlist entries): no info call. */
  prefetched?: boolean;
  /** The "Save playlist" batch this download belongs to, and its source position. */
  batchId?: string | null;
  batchIndex?: number;
  /** "Keep offline": the `addon:` ref this download replaces once it is saved. */
  streamRef?: string | null;
  /** A link sent from the phone: its request id, for progress reports. */
  phoneId?: string | null;
}

/** A link sent from the phone page (`phone://send`). */
export interface PhoneSend {
  id: string;
  url: string;
  action: "save" | "stream";
  mode: Mode;
  quality: string;
}

export interface PhoneSendDefaults {
  action: "save" | "stream";
  mode: Mode;
  quality: string;
  formats: Mode[];
  mp4: { value: string; label: string }[];
  mp3: { value: string; label: string }[];
}

export type PhoneSendStatus = "queued" | "waiting" | "saving" | "processing" | "done" | "failed" | "added";

export interface PhoneSendUpdate {
  id: string;
  status: PhoneSendStatus;
  percent?: number | null;
  title?: string | null;
  error?: string | null;
  playlist?: { name: string; done: number; total: number } | null;
}
/** Whether Windows lets direct phone connections reach Frequency or a `remote-access` add-on. */
export type FirewallStatus = "allowed" | "blocked" | "unknown";

/** One field of an add-on's settings, as declared in its manifest. */
export interface AddonSettingSpec {
  key: string;
  type: "string" | "bool" | "choice";
  label: string;
  hint?: string;
  default: unknown;
  options?: { value: string; label: string }[];
}

export type AddonStatus = "starting" | "running" | "stopped" | "failed";

/** An installed add-on (docs/addons.md). */
export interface AddonInfo {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  homepage: string | null;
  /** Capabilities this Frequency understands; unknown ones are in `warnings`. */
  capabilities: string[];
  warnings: string[];
  settingsSchema: AddonSettingSpec[];
  settings: Record<string, unknown>;
  enabled: boolean;
  status: AddonStatus;
  error: string | null;
  /** Last lines the add-on wrote to stderr. */
  log: string[];
}

/** A package checked before installing (confirmation sheet). */
export interface AddonPreview {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  homepage: string | null;
  minFrequency: string | null;
  api: number;
  capabilities: string[];
  settings: AddonSettingSpec[];
  warnings: string[];
  /** Version already installed when this is an update. */
  installedVersion: string | null;
}
