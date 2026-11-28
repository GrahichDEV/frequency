import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import type { PlaybackState } from "./usePlayback";
import { useTauriEvent } from "./useTauriEvent";
import type { MiniCommand, MiniSnapshot } from "../mini/protocol";
import { MINI_COMMAND, MINI_READY, MINI_STATE } from "../mini/protocol";

interface Options {
  /** Setting: show the mini player while Frequency is in the tray. */
  enabled: boolean;
  /** Setting: show the video in the mini player. */
  showVideo: boolean;
  /** The player header's "Video" toggle: off shows artwork in the main window, and here too. */
  mainVideo: boolean;
  toggle: () => void;
  changeVolume: (value: number) => void;
  toggleMute: () => void;
  stop: () => void;
  next: () => void;
}

/**
 * Main-window side of the desktop mini player. Tells Rust what is loaded (it
 * decides when the overlay shows), streams the playback state to the overlay a
 * few times per second and runs the commands it sends back.
 */
export function useMiniPlayer(player: PlaybackState, options: Options) {
  const { enabled, mainVideo } = options;
  const track = player.track;
  const isVideo = track?.mode === "mp4";
  // The overlay shows video only when all three agree; otherwise it looks like an MP3.
  const showVideo = options.showVideo && mainVideo && isVideo;

  useEffect(() => {
    void invoke("mini_update", {
      enabled,
      active: Boolean(track),
      video: enabled && showVideo,
    }).catch(() => undefined);
  }, [enabled, showVideo, track]);

  const snapshot: MiniSnapshot | null = track
    ? {
        title: track.title,
        channel: track.channel,
        thumbnail: track.thumbnail,
        path: track.path,
        isVideo,
        showVideo,
        volume: player.volume,
        muted: player.muted,
        playing: player.playing,
        current: player.current,
        duration: player.duration,
        rate: player.rate,
        sentAt: Date.now(),
      }
    : null;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const send = () => {
    const latest = snapshotRef.current;
    void emitTo("mini", MINI_STATE, latest ? { ...latest, sentAt: Date.now() } : null).catch(
      () => undefined,
    );
  };

  // `current` moves with timeupdate (~4×/s), which sets the broadcast rate; it
  // keeps firing while the main window is hidden because audio is playing.
  const tick = Math.floor(player.current * 4);
  useEffect(() => {
    if (enabled) send();
  }, [
    enabled,
    track?.path,
    track?.title,
    showVideo,
    player.playing,
    player.duration,
    player.rate,
    player.volume,
    player.muted,
    tick,
  ]);

  useTauriEvent<null>(MINI_READY, () => send());

  const actionsRef = useRef(options);
  actionsRef.current = options;
  useTauriEvent<MiniCommand>(MINI_COMMAND, (command) => {
    const actions = actionsRef.current;
    if (command === "toggle") actions.toggle();
    else if (command === "stop") actions.stop();
    else if (command === "next") actions.next();
    else if (command === "mute") actions.toggleMute();
    else if (typeof command === "object" && typeof command.volume === "number") {
      actions.changeVolume(command.volume);
    }
  });
}
