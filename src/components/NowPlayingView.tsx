import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject, type SyntheticEvent } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";

import type { Playlist, Track } from "../types";
import { formatAdded, formatBytes } from "../lib/format";
import { LibraryTable } from "./Library";
import type { PlaybackActions, PlaybackState } from "../lib/usePlayback";
import { formatEta } from "../lib/format";
import {
  ChevronLeftIcon,
  FilmIcon,
  FolderIcon,
  FullscreenExitIcon,
  MusicIcon,
  PauseFilled,
  PlayFilled,
  SkipBackIcon,
  SkipForwardIcon,
  SparkIcon,
} from "./Icons";

interface Props {
  track: Track;
  others: Track[];
  mediaRef: RefObject<HTMLMediaElement | null>;
  handlers: {
    onPlay: () => void;
    onPause: () => void;
    onEnded: () => void;
    onTimeUpdate: (event: SyntheticEvent<HTMLMediaElement>) => void;
    onProgress: (event: SyntheticEvent<HTMLMediaElement>) => void;
    onLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => void;
    onWaiting: () => void;
    onPlaying: () => void;
    onCanPlay: () => void;
    onError: () => void;
  };
  waiting: boolean;
  failed: string | null;
  state: PlaybackState;
  actions: PlaybackActions;
  isFullscreen: boolean;
  stageRef: RefObject<HTMLDivElement | null>;
  videoEnabled: boolean;
  ambientEnabled: boolean;
  onToggleVideo: () => void;
  onToggleAmbient: () => void;
  onToggle: () => void;
  onToggleFullscreen: () => void;
  onBack: () => void;
  onReveal: (path: string) => void;
  onPlay: (track: Track) => void;
  /** Right-click on a row of the list under the player (the playlist or "More in your library"). */
  onRowMenu?: (event: React.MouseEvent, track: Track) => void;
  /** Library actions for the "More in your library" table. */
  libraryActions?: {
    playlists: Playlist[];
    allTags: string[];
    onAddToPlaylist: (track: Track, playlistId: string) => void;
    onCreatePlaylistWithTrack: (track: Track, name: string) => void;
    onToggleTag: (track: Track, tag: string) => void;
    onRedownload: (track: Track, mode: "mp4" | "mp3", quality: string) => void;
    selectMode?: boolean;
    onBulkConvertMp3?: (tracks: Track[]) => void;
    onExitSelect?: () => void;
  };
}

/** The visual player: reserved stage + ambient backdrop. Controls live in the bottom bar. */
export function NowPlayingView({
  track,
  others,
  mediaRef,
  handlers,
  waiting,
  failed,
  state,
  actions,
  isFullscreen,
  stageRef,
  videoEnabled,
  ambientEnabled,
  onToggleVideo,
  onToggleAmbient,
  onToggle,
  onToggleFullscreen,
  onBack,
  onReveal,
  onPlay,
  onRowMenu,
  libraryActions,
}: Props) {
  const path = track.path ?? "";
  const inQueue = state.queue.length > 0;
  const queueTracks = inQueue ? state.queue : others;
  const queueTitle = inQueue ? (state.queueLabel ?? "Playlist") : "More in your library";
  // Chromium cannot decode these containers, so they are streamed live instead.
  // Streamed items come from their add-on (`src`), everything else from the file.
  const streamSrc = track.src ?? null;
  const src = useMemo(() => streamSrc ?? (path ? convertFileSrc(path) : ""), [streamSrc, path]);
  const streamed = Boolean(track.stream);
  const ambientRef = useRef<HTMLCanvasElement | null>(null);
  const isVideo = track.mode === "mp4";

  // Fade the stage out, swap the file while it is invisible, then fade back in.
  // The media element is never remounted, so nothing piles up in the DOM.
  const [shownSrc, setShownSrc] = useState(src);
  const [fading, setFading] = useState(false);

  useEffect(() => {
    if (src === shownSrc) return;
    setFading(true);
    const timer = window.setTimeout(() => {
      setShownSrc(src);
      setFading(false);
    }, 190);
    return () => window.clearTimeout(timer);
  }, [src, shownSrc]);

  // Ambient backdrop: a tiny mirrored frame behind the player, like YouTube's ambient mode.
  useEffect(() => {
    if (!isVideo || !ambientEnabled) return;
    const canvas = ambientRef.current;
    if (!canvas) return;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) return;
    canvas.width = 96;
    canvas.height = 54;

    // Paint the new artwork straight away so the ambient never lags behind
    // the switch (the video frames take over as soon as they decode).
    if (track.thumbnail) {
      const image = new Image();
      image.onload = () => {
        try {
          const scale = Math.max(canvas.width / image.width, canvas.height / image.height);
          const width = image.width * scale;
          const height = image.height * scale;
          context.drawImage(
            image,
            (canvas.width - width) / 2,
            (canvas.height - height) / 2,
            width,
            height,
          );
        } catch {
          // Cross-origin or broken thumbnail — the loop fills in later.
        }
      };
      image.src = track.thumbnail;
    }

    let frame = 0;
    let last = 0;
    const paint = (time: number) => {
      frame = window.requestAnimationFrame(paint);
      if (time - last < 110) return;
      last = time;
      const video = mediaRef.current as HTMLVideoElement | null;
      if (!video || video.readyState < 2) return;
      try {
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
      } catch {
        // Not ready / tainted — the layer simply stays as-is.
      }
    };

    frame = window.requestAnimationFrame(paint);
    return () => window.cancelAnimationFrame(frame);
  }, [isVideo, ambientEnabled, path, mediaRef, track.thumbnail]);


  return (
    <div className="np">
      {ambientEnabled ? (
        <div className="np-ambient" aria-hidden="true">
          {isVideo ? (
            <canvas ref={ambientRef} />
          ) : track.thumbnail ? (
            <img src={track.thumbnail} alt="" referrerPolicy="no-referrer" />
          ) : null}
        </div>
      ) : null}
      <div className={`np-shade ${ambientEnabled ? "" : "is-plain"}`} aria-hidden="true" />

      <div className="np-scroll">
        <header className={`np-head ${fading ? "is-fading" : ""}`}>
          <button type="button" className="icon-btn np-back" onClick={onBack} aria-label="Back">
            <ChevronLeftIcon size={20} />
          </button>
          <div className="np-titles">
            <span className={`np-kicker np-kicker-${track.mode}`}>
              {streamed ? "Streaming" : track.mode === "mp3" ? "Audio" : "Video"}
            </span>
            <h1 className="np-title" title={track.title}>
              {track.title}
            </h1>
            <p className="np-meta">
              {[
                track.channel,
                track.size ? formatBytes(track.size) : null,
                track.addedAt ? formatAdded(track.addedAt) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
          <div className="np-actions">
            {isVideo ? (
              <button
                type="button"
                className={`np-toggle ${videoEnabled ? "is-on" : ""}`}
                onClick={onToggleVideo}
                title={videoEnabled ? "Hide the video (audio keeps playing)" : "Show the video"}
              >
                <FilmIcon size={14} />
                Video
              </button>
            ) : null}
            <button
              type="button"
              className={`np-toggle ${ambientEnabled ? "is-on" : ""}`}
              onClick={onToggleAmbient}
              title={ambientEnabled ? "Turn the ambient glow off" : "Turn the ambient glow on"}
            >
              <SparkIcon size={14} />
              Ambient
            </button>
            {streamed ? null : (
              <button
                type="button"
                className="icon-btn"
                title="Show in folder"
                aria-label="Show in folder"
                onClick={() => path && onReveal(path)}
              >
                <FolderIcon size={17} />
              </button>
            )}
          </div>
        </header>

        {failed ? <p className="player-error">{failed}</p> : null}

        <div
          ref={stageRef}
          className={`np-media ${isVideo ? "is-video" : "is-audio"} ${fading ? "is-fading" : ""}`}
          style={
            !isVideo && track.thumbnail
              ? ({ "--art": `url("${track.thumbnail}")` } as CSSProperties)
              : undefined
          }
        >
          {isVideo ? (
            <video
              className={videoEnabled ? "" : "is-veiled"}
              ref={mediaRef as RefObject<HTMLVideoElement>}
              src={shownSrc}
              poster={track.thumbnail ?? undefined}
              autoPlay
              playsInline
              onClick={onToggle}
              onDoubleClick={onToggleFullscreen}
              {...handlers}
            />
          ) : (
            <>
              {track.thumbnail ? (
                <img
                  className="np-art"
                  src={track.thumbnail}
                  alt=""
                  referrerPolicy="no-referrer"
                />
              ) : (
                <div className="np-art np-art-empty">
                  <MusicIcon size={64} />
                </div>
              )}
              <audio ref={mediaRef as RefObject<HTMLAudioElement>} src={shownSrc} autoPlay {...handlers} />
            </>
          )}

          {isVideo && !videoEnabled ? (
            track.thumbnail ? (
              <img className="np-art" src={track.thumbnail} alt="" referrerPolicy="no-referrer" />
            ) : (
              <div className="np-art np-art-empty">
                <FilmIcon size={56} />
              </div>
            )
          ) : null}

          {waiting && isVideo ? <div className="player-buffer" aria-hidden="true" /> : null}

          {isFullscreen && isVideo ? (
            <div className="fs-bar" onClick={(event) => event.stopPropagation()}>
              <button
                type="button"
                className="fs-btn"
                onClick={() => actions.skip(-10)}
                aria-label="Back 10 seconds"
              >
                <SkipBackIcon size={20} />
              </button>
              <button
                type="button"
                className="fs-btn fs-btn-play"
                onClick={actions.toggle}
                aria-label={state.playing ? "Pause" : "Play"}
              >
                {state.playing ? <PauseFilled size={22} /> : <PlayFilled size={22} />}
              </button>
              <button
                type="button"
                className="fs-btn"
                onClick={() => actions.skip(10)}
                aria-label="Forward 10 seconds"
              >
                <SkipForwardIcon size={20} />
              </button>

              <span className="fs-time">{formatEta(state.current)}</span>

              <div
                className="fs-seek"
                role="slider"
                tabIndex={0}
                aria-label="Seek"
                aria-valuemin={0}
                aria-valuemax={Math.round(state.duration) || 0}
                aria-valuenow={Math.round(state.current)}
                onPointerDown={(event) => {
                  const element = event.currentTarget;
                  element.setPointerCapture(event.pointerId);
                  const seek = (clientX: number) => {
                    const rect = element.getBoundingClientRect();
                    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
                    if (state.duration > 0) actions.seekTo(ratio * state.duration);
                  };
                  seek(event.clientX);
                  const move = (moveEvent: PointerEvent) => seek(moveEvent.clientX);
                  const up = () => {
                    element.removeEventListener("pointermove", move);
                    element.removeEventListener("pointerup", up);
                  };
                  element.addEventListener("pointermove", move);
                  element.addEventListener("pointerup", up);
                }}
              >
                <div className="pb-seek-track">
                  <div
                    className="pb-seek-buffered"
                    style={{ width: `${Math.min(100, Math.max(0, state.buffered * 100))}%` }}
                  />
                  <div
                    className="pb-seek-played"
                    style={{
                      width: `${
                        state.duration > 0
                          ? Math.min(100, Math.max(0, (state.current / state.duration) * 100))
                          : 0
                      }%`,
                    }}
                  />
                </div>
              </div>

              <span className="fs-time fs-time-total">{formatEta(state.duration)}</span>

              <button
                type="button"
                className="fs-btn"
                onClick={actions.toggleFullscreen}
                aria-label="Exit fullscreen"
              >
                <FullscreenExitIcon size={19} />
              </button>
            </div>
          ) : null}

          {!isVideo ? (
            <span className="np-media-badge">
              <FilmIcon size={12} /> {track.mode === "mp3" ? "Audio only" : "Video"}
            </span>
          ) : null}
        </div>

        {queueTracks.length > 0 ? (
          <section className="np-more">
            <h2 className="section-title">{queueTitle}</h2>
            <LibraryTable
              tracks={queueTracks}
              activeKey={track.key}
              onPlay={onPlay}
              onReveal={onReveal}
              onCancel={() => undefined}
              playlists={libraryActions?.playlists}
              allTags={libraryActions?.allTags}
              onAddToPlaylist={libraryActions?.onAddToPlaylist}
              onCreatePlaylistWithTrack={libraryActions?.onCreatePlaylistWithTrack}
              onToggleTag={libraryActions?.onToggleTag}
              onRedownload={libraryActions?.onRedownload}
              onRowMenu={onRowMenu}
            />
          </section>
        ) : null}

        <p className="player-hint">
          <span className="kbd">Space</span> play/pause · <span className="kbd">←</span>
          <span className="kbd">→</span> seek · <span className="kbd">M</span> mute ·{" "}
          <span className="kbd">Esc</span> back to library
        </p>
      </div>
    </div>
  );
}