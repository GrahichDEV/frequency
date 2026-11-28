/** Events between the main window (owns the media element) and the mini player. */

/** main → mini: what is loaded and where playback is; `null` when nothing is. */
export const MINI_STATE = "mini://state";
/** mini → main: a transport command. */
export const MINI_COMMAND = "mini://command";
/** mini → main: the overlay loaded and wants a snapshot straight away. */
export const MINI_READY = "mini://ready";
/** Rust → mini: the overlay was shown (`true`) or hidden (`false`). */
export const MINI_VISIBLE = "mini://visible";

export type MiniCommand =
  | "toggle"
  | "stop"
  | "next"
  | "mute"
  /** Set the main element's volume (0–1); a value above 0 also unmutes. */
  | { volume: number };

export interface MiniSnapshot {
  title: string;
  channel: string | null;
  thumbnail: string | null;
  path: string | null;
  isVideo: boolean;
  /**
   * Video item, the main window's "Video" toggle is on and the "show video in
   * the mini player" setting is on. Otherwise the overlay is controls-only.
   */
  showVideo: boolean;
  /** The main element's volume (0–1) and mute state. */
  volume: number;
  muted: boolean;
  playing: boolean;
  current: number;
  duration: number;
  rate: number;
  /** `Date.now()` when sent, so the overlay can extrapolate the position. */
  sentAt: number;
}

/** localStorage keys, shared by both windows (same origin). */
export const MINI_ENABLED_KEY = "frequency.mini";
export const MINI_VIDEO_KEY = "frequency.miniVideo";
