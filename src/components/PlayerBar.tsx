import { useRef, useState } from "react";
import type { PlaybackState } from "../lib/usePlayback";
import { formatEta, formatLabel } from "../lib/format";
import {
  CloseIcon,
  FilmIcon,
  FullscreenExitIcon,
  FullscreenIcon,
  MusicIcon,
  MutedIcon,
  PauseFilled,
  PlayFilled,
  SkipBackIcon,
  SkipForwardIcon,
  VolumeIcon,
} from "./Icons";

const SKIP_SECONDS = 10;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

interface Actions {
  toggle: () => void;
  skip: (seconds: number) => void;
  seekTo: (time: number) => void;
  changeVolume: (value: number) => void;
  toggleMute: () => void;
  cycleRate: () => void;
  toggleFullscreen: () => void;
}

interface Props {
  state: PlaybackState;
  actions: Actions;
  isFullscreen: boolean;
  playerVisible: boolean;
  onShow: () => void;
  onClose: () => void;
}

function SeekRow({
  current,
  duration,
  buffered,
  disabled,
  onSeek,
}: {
  current: number;
  duration: number;
  buffered: number;
  disabled: boolean;
  onSeek: (time: number) => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);

  const ratioAt = (clientX: number) => {
    const track = trackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    return clamp((clientX - rect.left) / rect.width, 0, 1);
  };

  const seekTo = (clientX: number) => {
    if (disabled || !duration) return;
    onSeek(ratioAt(clientX) * duration);
  };

  const played = duration > 0 ? clamp((current / duration) * 100, 0, 100) : 0;

  return (
    <div className="pb-seek-row">
      <span className="pb-time">{formatEta(current)}</span>
      <div
        ref={trackRef}
        className={`pb-seek ${dragging ? "is-dragging" : ""} ${disabled ? "is-disabled" : ""}`}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label="Seek"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration) || 0}
        aria-valuenow={Math.round(current)}
        aria-disabled={disabled}
        onPointerDown={(event) => {
          if (disabled) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragging(true);
          seekTo(event.clientX);
        }}
        onPointerMove={(event) => {
          setHoverRatio(ratioAt(event.clientX));
          if (dragging) seekTo(event.clientX);
        }}
        onPointerUp={(event) => {
          setDragging(false);
          event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerLeave={() => setHoverRatio(null)}
        onKeyDown={(event) => {
          if (disabled) return;
          if (event.key === "ArrowLeft") onSeek(current - 5);
          if (event.key === "ArrowRight") onSeek(current + 5);
        }}
      >
        <div className="pb-seek-track">
          <div className="pb-seek-buffered" style={{ width: `${clamp(buffered * 100, 0, 100)}%` }} />
          <div className="pb-seek-played" style={{ width: `${played}%` }}>
            <span className="pb-seek-thumb" />
          </div>
        </div>
        {hoverRatio !== null && duration > 0 ? (
          <span className="pb-seek-tip" style={{ left: `${hoverRatio * 100}%` }}>
            {formatEta(hoverRatio * duration)}
          </span>
        ) : null}
      </div>
      <span className="pb-time pb-time-total">{duration > 0 ? formatEta(duration) : "0:00"}</span>
    </div>
  );
}

/** Spotify-style transport bar pinned to the bottom of the app. Always visible. */
export function PlayerBar({
  state,
  actions,
  isFullscreen,
  playerVisible,
  onShow,
  onClose,
}: Props) {
  const idle = !state.track;
  const isVideo = state.track?.mode === "mp4";

  return (
    <footer className={`playerbar ${idle ? "is-idle" : ""}`}>
      <button
        type="button"
        className="pb-now"
        onClick={onShow}
        disabled={idle}
        title={idle ? "Nothing playing" : playerVisible ? "Already showing" : "Show the player"}
      >
        <span className="pb-art">
          {state.track?.thumbnail ? (
            <img src={state.track.thumbnail} alt="" referrerPolicy="no-referrer" />
          ) : (
            <span className="pb-art-fallback">
              {isVideo ? <FilmIcon size={18} /> : <MusicIcon size={18} />}
            </span>
          )}
        </span>
        <span className="pb-meta">
          <span className="pb-title">{state.track?.title ?? "Nothing playing"}</span>
          <span className="pb-sub">
            {state.track
              ? [state.track.channel, state.track.stream ? "Streaming" : formatLabel(state.track.path, state.track.mode)]
                  .filter(Boolean)
                  .join(" · ")
              : "Pick something from your library"}
          </span>
        </span>
      </button>

      <div className="pb-center">
        <div className="pb-transport">
          <button
            type="button"
            className="pb-btn"
            title={`Back ${SKIP_SECONDS} seconds`}
            aria-label={`Back ${SKIP_SECONDS} seconds`}
            disabled={idle}
            onClick={() => actions.skip(-SKIP_SECONDS)}
          >
            <SkipBackIcon size={18} />
          </button>
          <button
            type="button"
            className="pb-btn pb-btn-play"
            title={state.playing ? "Pause (space)" : "Play (space)"}
            aria-label={state.playing ? "Pause" : "Play"}
            disabled={idle}
            onClick={actions.toggle}
          >
            {state.playing ? <PauseFilled size={18} /> : <PlayFilled size={18} />}
          </button>
          <button
            type="button"
            className="pb-btn"
            title={`Forward ${SKIP_SECONDS} seconds`}
            aria-label={`Forward ${SKIP_SECONDS} seconds`}
            disabled={idle}
            onClick={() => actions.skip(SKIP_SECONDS)}
          >
            <SkipForwardIcon size={18} />
          </button>
        </div>

        <SeekRow
          current={state.current}
          duration={state.duration}
          buffered={state.buffered}
          disabled={idle}
          onSeek={actions.seekTo}
        />
      </div>

      <div className="pb-right">
        <button
          type="button"
          className="pb-btn pb-rate"
          title="Playback speed"
          aria-label={`Playback speed ${state.rate}x`}
          disabled={idle}
          onClick={actions.cycleRate}
        >
          {state.rate}&times;
        </button>

        <div className="pb-volume">
          <button
            type="button"
            className="pb-btn"
            title={state.muted ? "Unmute (m)" : "Mute (m)"}
            aria-label={state.muted ? "Unmute" : "Mute"}
            disabled={idle}
            onClick={actions.toggleMute}
          >
            {state.muted || state.volume === 0 ? <MutedIcon size={17} /> : <VolumeIcon size={17} />}
          </button>
          <input
            className="pb-volume-slider"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={state.muted ? 0 : state.volume}
            aria-label="Volume"
            disabled={idle}
            onChange={(event) => actions.changeVolume(Number(event.target.value))}
          />
        </div>

        <button
          type="button"
          className="pb-btn"
          title={isFullscreen ? "Exit fullscreen (f)" : "Fullscreen (f)"}
          aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
          disabled={idle || !isVideo}
          onClick={actions.toggleFullscreen}
        >
          {isFullscreen ? <FullscreenExitIcon size={17} /> : <FullscreenIcon size={17} />}
        </button>

        <button
          type="button"
          className="pb-btn pb-close"
          title="Stop and clear"
          aria-label="Stop and clear"
          disabled={idle}
          onClick={onClose}
        >
          <CloseIcon size={16} />
        </button>
      </div>
    </footer>
  );
}
