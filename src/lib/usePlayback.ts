import { useCallback, useRef, useState } from "react";
import type { RefObject, SyntheticEvent } from "react";
import type { Track } from "../types";

const SPEEDS = [1, 1.25, 1.5, 2, 0.75];
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** A finished item whose file is on disk (or a streamed item that can play now). */
const playable = (track: Track | undefined): track is Track =>
  Boolean(
    track &&
      track.status === "ready" &&
      track.path &&
      !track.missing &&
      !track.error &&
      track.stream?.available !== false,
  );

export interface PlaybackActions {
  toggle: () => void;
  seekTo: (time: number) => void;
  skip: (seconds: number) => void;
  changeVolume: (value: number) => void;
  toggleMute: () => void;
  cycleRate: () => void;
  toggleFullscreen: () => void;
}

export interface PlaybackState {
  track: Track | null;
  playing: boolean;
  current: number;
  duration: number;
  buffered: number;
  volume: number;
  muted: boolean;
  rate: number;
  waiting: boolean;
  failed: string | null;
  /** Playlist (or other) tracks playing in order; empty for a one-off play. */
  queue: Track[];
  queueIndex: number;
  queueLabel: string | null;
}

const IDLE: PlaybackState = {
  track: null,
  playing: false,
  current: 0,
  duration: 0,
  buffered: 0,
  volume: 1,
  muted: false,
  rate: 1,
  waiting: false,
  failed: null,
  queue: [],
  queueIndex: 0,
  queueLabel: null,
};

/**
 * Owns the single media element's state so the player bar and the now-playing
 * view can both drive it. The element itself is rendered by the view.
 */
export function usePlayback(fullscreenTarget?: RefObject<HTMLElement | null>) {
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const [state, setState] = useState<PlaybackState>(IDLE);

  /**
   * For a one-off play (no queue): the list it was started from, in display
   * order. Only auto-advance reads it, so the UI keeps showing "More in your
   * library" instead of a queue.
   */
  const contextRef = useRef<Track[]>([]);

  const load = useCallback(
    (track: Track, options?: { queue?: Track[]; label?: string; context?: Track[] }) => {
      const queue = options?.queue ?? [];
      const index = queue.findIndex((entry) => entry.path === track.path);
      contextRef.current = queue.length > 0 ? [] : (options?.context ?? []);
      setState((current) => ({
        ...IDLE,
        track,
        queue,
        queueIndex: index >= 0 ? index : 0,
        queueLabel: options?.label ?? null,
        volume: current.volume,
        muted: current.muted,
        waiting: true,
      }));
    },
    [],
  );

  /**
   * The state for the item after the current one: the next playable entry of the
   * queue, or of the play context for a one-off play, wrapping round to the top.
   * Missing, failed or still-downloading entries are skipped; the scan covers the
   * list once, so an all-broken list can't loop. When nothing else is playable
   * the current track starts over (playback never just stops).
   */
  const findNext = (current: PlaybackState, fallback?: Track[]): { track: Track; index: number } | null => {
    if (!current.track) return null;
    const inQueue = current.queue.length > 0;
    let list = inQueue ? current.queue : (fallback ?? contextRef.current);
    let at = inQueue
      ? current.queueIndex
      : list.findIndex((entry) => entry.path === current.track?.path);
    if (list.length === 0) list = [current.track];
    if (at < 0) at = -1;

    for (let step = 1; step <= list.length; step++) {
      const index = (at + step + list.length) % list.length;
      const candidate = list[index];
      if (!playable(candidate) || candidate.path === current.track.path) continue;
      return { track: candidate, index };
    }
    return null;
  };

  const advance = (current: PlaybackState, fallback?: Track[]): PlaybackState | null => {
    if (!current.track) return null;
    const inQueue = current.queue.length > 0;
    const found = findNext(current, fallback);
    if (found) {
      const { track: candidate, index } = found;
      // The element swaps its source after a short fade; start it once it has.
      window.setTimeout(() => {
        void mediaRef.current?.play().catch(() => undefined);
      }, 300);
      return {
        ...IDLE,
        track: candidate,
        queue: current.queue,
        queueIndex: inQueue ? index : 0,
        queueLabel: current.queueLabel,
        volume: current.volume,
        muted: current.muted,
        rate: current.rate,
        waiting: true,
      };
    }

    // Nothing else to play: repeat this one.
    window.setTimeout(() => {
      const media = mediaRef.current;
      if (!media) return;
      media.currentTime = 0;
      void media.play().catch(() => undefined);
    }, 0);
    return { ...current, current: 0 };
  };
  const advanceRef = useRef(advance);
  advanceRef.current = advance;
  const findNextRef = useRef(findNext);
  findNextRef.current = findNext;

  /** The track auto-advance would play next, without moving (for warming it up). */
  const peekNext = useCallback(
    (current: PlaybackState): Track | null => findNextRef.current(current)?.track ?? null,
    [],
  );

  /** Skip to the next item (the mini player's and the transport's "next"). */
  const next = useCallback((fallback?: Track[]) => {
    setState((current) => advanceRef.current(current, fallback) ?? current);
  }, []);

  /**
   * Put a track right after the current one ("next") or at the end of the queue.
   * A one-off play becomes a queue that starts with the current track.
   */
  const enqueue = useCallback((track: Track, where: "next" | "end") => {
    setState((current) => {
      if (!current.track || !track.path || track.path === current.track.path) return current;
      const base = current.queue.length > 0 ? current.queue : [current.track];
      const index = current.queue.length > 0 ? current.queueIndex : 0;
      const before = base.slice(0, index + 1);
      const after = base.slice(index + 1).filter((entry) => entry.path !== track.path);
      const queue =
        where === "next" ? [...before, track, ...after] : [...before, ...after, track];
      return {
        ...current,
        queue,
        queueIndex: index,
        queueLabel: current.queue.length > 0 ? current.queueLabel : "Queue",
      };
    });
  }, []);

  const unload = useCallback(() => {
    const media = mediaRef.current;
    if (media) media.pause();
    setState((current) => ({ ...IDLE, volume: current.volume, muted: current.muted }));
  }, []);

  const toggle = useCallback(() => {
    const media = mediaRef.current;
    if (!media) return;
    if (media.paused) {
      void media.play().catch(() =>
        setState((current) => ({ ...current, failed: "Playback was blocked by the browser." })),
      );
    } else {
      media.pause();
    }
  }, []);

  const seekTo = useCallback((time: number) => {
    const media = mediaRef.current;
    if (!media || !Number.isFinite(media.duration) || media.duration <= 0) return;
    media.currentTime = clamp(time, 0, media.duration);
    setState((current) => ({ ...current, current: media.currentTime }));
  }, []);

  const skip = useCallback(
    (seconds: number) => seekTo((mediaRef.current?.currentTime ?? 0) + seconds),
    [seekTo],
  );

  const changeVolume = useCallback((value: number) => {
    const media = mediaRef.current;
    if (!media) return;
    const next = clamp(value, 0, 1);
    media.volume = next;
    media.muted = next === 0;
    setState((current) => ({ ...current, volume: next, muted: media.muted }));
  }, []);

  const toggleMute = useCallback(() => {
    const media = mediaRef.current;
    if (!media) return;
    media.muted = !media.muted;
    setState((current) => ({ ...current, muted: media.muted }));
  }, []);

  const cycleRate = useCallback(() => {
    const media = mediaRef.current;
    if (!media) return;
    const index = SPEEDS.indexOf(media.playbackRate);
    const next = SPEEDS[(index + 1) % SPEEDS.length];
    media.playbackRate = next;
    setState((current) => ({ ...current, rate: next }));
  }, []);

  // Fullscreen goes on the stage (not the <video>) so our own controls can be
  // drawn inside it — and no browser "…" menu shows up.
  const toggleFullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        const target = fullscreenTarget?.current ?? mediaRef.current;
        if (target) await target.requestFullscreen();
      }
    } catch {
      // Fullscreen can be refused; nothing to report.
    }
  }, [fullscreenTarget]);

  const handlers = {
    onPlay: () => setState((current) => ({ ...current, playing: true, waiting: false })),
    onPause: () => setState((current) => ({ ...current, playing: false })),
    // Never stops: the next playable item starts, wrapping round the list.
    onEnded: () =>
      setState((current) => advanceRef.current(current) ?? { ...current, playing: false }),
    onTimeUpdate: (event: SyntheticEvent<HTMLMediaElement>) => {
      // Read the value now: `currentTarget` is null once the handler returns.
      const time = event.currentTarget.currentTime;
      setState((current) => ({ ...current, current: time }));
    },
    onProgress: (event: SyntheticEvent<HTMLMediaElement>) => {
      const media = event.currentTarget;
      const ranges = media.buffered;
      if (!ranges.length || !Number.isFinite(media.duration) || media.duration <= 0) return;
      const ratio = ranges.end(ranges.length - 1) / media.duration;
      setState((current) => ({ ...current, buffered: ratio }));
    },
    onLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => {
      const media = event.currentTarget;
      const duration = media.duration || 0;
      const volume = media.volume;
      const muted = media.muted;
      const rate = media.playbackRate;
      setState((current) => ({ ...current, duration, volume, muted, rate }));
    },
    onWaiting: () => setState((current) => ({ ...current, waiting: true })),
    onPlaying: () => setState((current) => ({ ...current, waiting: false })),
    onCanPlay: () => setState((current) => ({ ...current, waiting: false })),
    onError: () =>
      setState((current) => ({
        ...current,
        failed: "This file is not MP4 or MP3, which are the formats Frequency plays.",
      })),
  };

  return {
    state,
    mediaRef: mediaRef as RefObject<HTMLMediaElement | null>,
    handlers,
    load,
    unload,
    next,
    enqueue,
    peekNext,
    actions: { toggle, seekTo, skip, changeVolume, toggleMute, cycleRate, toggleFullscreen },
  };
}
