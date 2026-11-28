import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { PlaybackState } from "./usePlayback";

/** The Discord application ("Frequency") whose name and logo the status shows. */
const CLIENT_ID = (import.meta.env.VITE_DISCORD_CLIENT_ID as string | undefined)?.trim() ?? "";

/** False when the build has no Discord application id (forks without one, dev builds). */
export const DISCORD_CONFIGURED = /^\d{15,25}$/.test(CLIENT_ID);

/**
 * Shows the playing track as "Listening to Frequency" on the user's Discord profile
 * (Rich Presence, through the local Discord app — `src-tauri/src/discord.rs`).
 * Sends on track change, play/pause and seeks only, never per tick; clears when
 * paused, stopped or switched off.
 */
export function useDiscordPresence(player: PlaybackState, enabled: boolean) {
  const track = player.track;
  const active = DISCORD_CONFIGURED && enabled && Boolean(track) && player.playing;
  const rate = player.rate || 1;

  // When the track would have started at normal speed: moves only on seeks.
  const startMs = active ? Date.now() - (player.current * 1000) / rate : 0;
  const sent = useRef<{ key: string; startMs: number } | null>(null);
  const shown = useRef(false);

  useEffect(() => {
    if (!active || !track) {
      if (shown.current) {
        shown.current = false;
        sent.current = null;
        void invoke("discord_clear").catch(() => undefined);
      }
      return;
    }

    const key = `${track.path ?? track.title}|${player.duration}|${rate}`;
    const last = sent.current;
    // Same track and no seek (start drifts < 2 s): nothing new to tell Discord.
    if (last && last.key === key && Math.abs(last.startMs - startMs) < 2000) return;

    sent.current = { key, startMs };
    shown.current = true;
    const durationMs = player.duration > 0 ? (player.duration * 1000) / rate : 0;

    void invoke("discord_presence", {
      presence: {
        clientId: CLIENT_ID,
        title: track.title,
        artist: track.channel || null,
        // The track's artwork; without one, the Discord application's "logo" art asset.
        image:
          track.thumbnail && /^https:\/\//.test(track.thumbnail) ? track.thumbnail : null,
        startMs: Math.round(startMs),
        endMs: durationMs ? Math.round(startMs + durationMs) : null,
        buttonLabel: null,
        buttonUrl: null,
      },
    }).catch(() => undefined);
    // startMs changes every tick by design; the drift check above filters it.
  });

  // Leaving the page (app quit) takes the status down too.
  useEffect(
    () => () => {
      if (shown.current) void invoke("discord_clear").catch(() => undefined);
    },
    [],
  );
}
