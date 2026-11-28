export type Mode = "mp4" | "mp3";

export type LibraryFilter = "all" | "video" | "audio";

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
}

/** "Listen on your phone": the LAN server (src-tauri/src/phone). */
export interface PhoneStatus {
  enabled: boolean;
  /** The port actually bound (47800 unless that was taken). */
  port: number | null;
  /** Private IPv4 addresses a phone on the same network can reach, likely one first. */
  addresses: { ip: string; name: string }[];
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
}

/** A download in flight — the card exists before the job even starts. */
export interface PendingDownload {
  id: string;
  jobId: string | null;
  url: string;
  mode: Mode;
  quality: string;
  status: "fetching" | "starting" | "downloading" | "processing" | "error" | "canceled";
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
}