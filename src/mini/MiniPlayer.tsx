import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTauriEvent } from "../lib/useTauriEvent";
import {
  FilmIcon,
  MusicIcon,
  MutedIcon,
  NextFilled,
  OpenAppIcon,
  PauseFilled,
  PlayFilled,
  StopFilled,
  VolumeIcon,
} from "../components/Icons";
import type { MiniCommand, MiniSnapshot } from "./protocol";
import { MINI_COMMAND, MINI_READY, MINI_STATE, MINI_VISIBLE } from "./protocol";

/** Resync the muted copy when it is further than this from the main element. */
const MAX_DRIFT = 0.3;

const send = (command: MiniCommand) =>
  void emitTo("main", MINI_COMMAND, command).catch(() => undefined);

/** Where the main element is now, extrapolated from the last snapshot. */
const expectedTime = (state: MiniSnapshot) =>
  state.current + (state.playing ? ((Date.now() - state.sentAt) / 1000) * state.rate : 0);

/**
 * The overlay. Audio always plays in the main window; a video item gets its own
 * muted <video> of the same file here, kept in step with the main element.
 */
export function MiniPlayer() {
  const [state, setState] = useState<MiniSnapshot | null>(null);
  const [visible, setVisible] = useState(false);
  /** Slider position while dragging, so broadcast echoes don't fight the thumb. */
  const [dragVolume, setDragVolume] = useState<number | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  useTauriEvent<MiniSnapshot | null>(MINI_STATE, setState);
  useTauriEvent<boolean>(MINI_VISIBLE, setVisible);

  useEffect(() => {
    void getCurrentWindow()
      .isVisible()
      .then(setVisible)
      .catch(() => undefined);
    void emitTo("main", MINI_READY, null).catch(() => undefined);
  }, []);

  // The video only exists while the overlay is on screen, so a hidden overlay decodes nothing.
  const showVideo = visible && Boolean(state?.showVideo && state.path);
  const src = showVideo && state?.path ? convertFileSrc(state.path) : "";

  const syncVideo = () => {
    const video = videoRef.current;
    const latest = stateRef.current;
    if (!video || !latest || video.readyState < 1 || video.seeking) return;
    if (video.playbackRate !== latest.rate) video.playbackRate = latest.rate;
    const target = expectedTime(latest);
    if (Math.abs(video.currentTime - target) > MAX_DRIFT) video.currentTime = target;
    if (latest.playing && video.paused) void video.play().catch(() => undefined);
    if (!latest.playing && !video.paused) video.pause();
  };

  useEffect(syncVideo, [state, src]);

  const silent = Boolean(state && (state.muted || state.volume === 0));
  const shownVolume = dragVolume ?? (state && !state.muted ? state.volume : 0);
  // A muted element at volume 0 would stay silent after unmuting, so bring it back to half.
  const toggleMute = () => {
    if (!state) return;
    if (state.volume === 0) send({ volume: 0.5 });
    else send("mute");
  };

  const progress =
    state && state.duration > 0 ? Math.min(100, (expectedTime(state) / state.duration) * 100) : 0;

  return (
    <div className={`mini ${showVideo ? "has-video" : ""}`} data-tauri-drag-region>
      {showVideo ? (
        <div className="mini-screen" data-tauri-drag-region>
          <video
            ref={videoRef}
            src={src}
            poster={state?.thumbnail ?? undefined}
            muted
            playsInline
            preload="auto"
            onLoadedMetadata={syncVideo}
            onCanPlay={syncVideo}
          />
        </div>
      ) : null}

      <div className="mini-bar" data-tauri-drag-region>
        {!showVideo ? (
          <span className="mini-art" data-tauri-drag-region>
            {state?.thumbnail ? (
              <img src={state.thumbnail} alt="" referrerPolicy="no-referrer" draggable={false} />
            ) : state?.isVideo ? (
              <FilmIcon size={16} />
            ) : (
              <MusicIcon size={16} />
            )}
          </span>
        ) : null}

        <span className="mini-controls" data-tauri-drag-region>
          <button
            type="button"
            className="mini-btn mini-play"
            aria-label={state?.playing ? "Pause" : "Play"}
            disabled={!state}
            onClick={() => send("toggle")}
          >
            {state?.playing ? <PauseFilled size={16} /> : <PlayFilled size={16} />}
          </button>
          <button
            type="button"
            className="mini-btn"
            aria-label="Stop"
            disabled={!state}
            onClick={() => send("stop")}
          >
            <StopFilled size={15} />
          </button>
          <button
            type="button"
            className="mini-btn"
            aria-label="Next"
            disabled={!state}
            onClick={() => send("next")}
          >
            <NextFilled size={15} />
          </button>
          <span className="mini-volume" data-tauri-drag-region>
            <button
              type="button"
              className="mini-btn"
              aria-label={silent ? "Unmute" : "Mute"}
              disabled={!state}
              onClick={toggleMute}
            >
              {silent ? <MutedIcon size={15} /> : <VolumeIcon size={15} />}
            </button>
            <input
              className="mini-volume-slider"
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={shownVolume}
              aria-label="Volume"
              disabled={!state}
              style={{ "--fill": `${shownVolume * 100}%` } as CSSProperties}
              onChange={(event) => {
                const value = Number(event.target.value);
                setDragVolume(value);
                send({ volume: value });
              }}
              onPointerUp={() => setDragVolume(null)}
              onKeyUp={() => setDragVolume(null)}
              onBlur={() => setDragVolume(null)}
            />
          </span>

          <button
            type="button"
            className="mini-btn mini-open"
            aria-label="Open Frequency"
            onClick={() => void invoke("mini_open_main").catch(() => undefined)}
          >
            <OpenAppIcon size={15} />
          </button>
        </span>
      </div>

      <span className="mini-progress" aria-hidden="true">
        <span style={{ width: `${progress}%` }} />
      </span>
    </div>
  );
}
