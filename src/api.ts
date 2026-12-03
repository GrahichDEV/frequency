import { invoke } from "@tauri-apps/api/core";
import type {
  AddonInfo,
  AddonPreview,
  Artist,
  ChannelArt,
  EnvInfo,
  FirewallStatus,
  JobProgress,
  JobStarted,
  LibraryDoc,
  LibraryItem,
  Mode,
  Playlist,
  PhoneSendDefaults,
  PhoneSendUpdate,
  PhoneStatus,
  PlaylistInfo,
  RemoteStatus,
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
  /** The title bar's choices, which links sent from the phone start from. */
  phoneSetSendDefaults: (defaults: PhoneSendDefaults) => invoke<void>("phone_set_send_defaults", { defaults }),
  /** Progress of a link sent from the phone (shown in its "Add" tab). */
  phoneSendUpdate: (update: PhoneSendUpdate) => invoke<void>("phone_send_update", { update }),
  /** "Phone app (anywhere)": the built-in remote access (src-tauri/src/phone/remote). */
  remoteStatus: () => invoke<RemoteStatus>("remote_status"),
  remoteSetEnabled: (enabled: boolean) => invoke<RemoteStatus>("remote_set_enabled", { enabled }),
  /** New pairing secret: every paired phone has to scan again. */
  remoteNewPairing: () => invoke<RemoteStatus>("remote_new_pairing"),
  /** Hides the one-time "Remote access is now built in" notice. */
  remoteDismissNotice: () => invoke<void>("remote_dismiss_notice"),
  /** Windows Firewall for Frequency itself: "allowed", "blocked" or "unknown". */
  remoteFirewallStatus: () => invoke<FirewallStatus>("remote_firewall_status"),
  /** Asks Windows (UAC prompt) for Frequency's inbound UDP rule; answers with the new status. */
  remoteFirewallAllow: () => invoke<FirewallStatus>("remote_firewall_allow"),
  addonsList: () => invoke<AddonInfo[]>("addons_list"),
  addonsInspect: (zipPath: string) => invoke<AddonPreview>("addons_inspect", { zipPath }),
  addonsInstall: (zipPath: string, expectedId?: string) =>
    invoke<Omit<AddonPreview, "installedVersion">>("addons_install", { zipPath, expectedId }),
  addonsSetEnabled: (id: string, enabled: boolean) =>
    invoke<AddonInfo>("addons_set_enabled", { id, enabled }),
  addonsRemove: (id: string, keepData: boolean) => invoke<void>("addons_remove", { id, keepData }),
  addonsSetSettings: (id: string, settings: Record<string, unknown>) =>
    invoke<AddonInfo>("addons_set_settings", { id, settings }),
  /** JSON call to a running add-on; `path` starts with /v1/. */
  addonsCall: <T = unknown>(id: string, method: string, path: string, body?: unknown) =>
    invoke<T>("addons_call", { id, method, path, body: body ?? null }),
  /** Windows Firewall for a `remote-access` add-on: "allowed", "blocked" or "unknown". */
  addonsFirewallStatus: (id: string) => invoke<FirewallStatus>("addons_firewall_status", { id }),
  /** Asks Windows (UAC prompt) for the add-on's inbound rule; answers with the new status. */
  addonsFirewallAllow: (id: string) => invoke<FirewallStatus>("addons_firewall_allow", { id }),
  saveLibrary: (items: LibraryItem[], playlists: Playlist[]) =>
    invoke<void>("save_library", { items, playlists }),
};
