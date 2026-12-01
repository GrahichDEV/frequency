import { invoke } from "@tauri-apps/api/core";
import type {
  Artist,
  ChannelArt,
  EnvInfo,
  JobProgress,
  JobStarted,
  LibraryDoc,
  LibraryItem,
  Mode,
  Playlist,
  PhoneStatus,
  PlaylistInfo,
  ScannedFile,
  SourceInfo,
  Settings,
  StreamHeaders,
  ToolInfo,
  VideoInfo,
} from "./types";

/** Thin typed wrapper around the Rust commands registered in `src-tauri`. */
export const api = {
  environment: () => invoke<EnvInfo>("get_environment"),
  ensureEngine: () => invoke<ToolInfo>("ensure_ytdlp"),
  info: (url: string) => invoke<VideoInfo>("fetch_info", { url }),
  playlistInfo: (url: string) => invoke<PlaylistInfo>("playlist_info", { url }),
  channelArt: (channelUrl: string) => invoke<ChannelArt>("channel_art", { channelUrl }),
  settings: () => invoke<Settings>("get_settings"),
  convertToMp3: (path: string, quality: string) =>
    invoke<{ path: string; size: number }>("convert_to_mp3", { path, quality }),
  forgetIndexed: (path: string) => invoke<void>("forget_indexed", { path }),
  scanSources: () => invoke<ScannedFile[]>("scan_sources"),
  loadSourceIndex: () => invoke<ScannedFile[]>("load_source_index"),
  sourceInfo: () => invoke<SourceInfo[]>("source_info"),
  addSource: (path: string) => invoke<Settings>("add_source", { path }),
  removeSource: (path: string) => invoke<Settings>("remove_source", { path }),
  setMediaDir: (path: string) => invoke<Settings>("set_media_dir", { path }),
  importLibrary: (file: string) => invoke<number>("import_library", { file }),
  artists: () => invoke<Artist[]>("load_artists"),
  saveArtists: (artists: Artist[]) => invoke<void>("save_artists", { artists }),

  start: (url: string, mode: Mode, quality: string, headers?: StreamHeaders) =>
    invoke<JobStarted>("start_download", { url, mode, quality, headers }),
  cancel: (jobId: string) => invoke<void>("cancel_download", { jobId }),
  status: (jobId: string) => invoke<JobProgress>("job_status", { jobId }),
  reveal: (path: string) => invoke<void>("reveal_path", { path }),
  deleteFile: (path: string) => invoke<void>("delete_file", { path }),
  library: () => invoke<LibraryDoc>("load_library"),
  phoneStatus: () => invoke<PhoneStatus>("phone_status"),
  phoneSetEnabled: (enabled: boolean) => invoke<PhoneStatus>("phone_set_enabled", { enabled }),
  phoneNewKey: () => invoke<PhoneStatus>("phone_new_key"),
  saveLibrary: (items: LibraryItem[], playlists: Playlist[]) =>
    invoke<void>("save_library", { items, playlists }),
};
