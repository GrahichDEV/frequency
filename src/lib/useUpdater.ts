import { useCallback, useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";

/** First automatic check after startup, then every few hours. */
const FIRST_CHECK_MS = 10_000;
const INTERVAL_MS = 6 * 60 * 60 * 1000;

export type UpdateStatus =
  | "idle"
  | "checking"
  | "uptodate"
  | "available"
  | "downloading"
  | "installing"
  | "error";

export interface Updater {
  /** The running version, e.g. "0.2.0". */
  current: string | null;
  status: UpdateStatus;
  /** Version on offer when `available` (and while installing it). */
  version: string | null;
  notes: string | null;
  /** 0–1 while downloading, `null` when the size is unknown. */
  progress: number | null;
  error: string | null;
  /** "Later": the banner stays away until the next launch. */
  dismissed: boolean;
  checkNow: () => void;
  install: () => void;
  dismiss: () => void;
}

function friendly(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause ?? "");
  if (/signature/i.test(message)) {
    return "The update didn't pass its signature check, so it wasn't installed.";
  }
  return "Couldn't check for updates right now. Check your connection and try again.";
}

/**
 * Signed self-updates through the Tauri updater. Checks quietly ~10 s after
 * launch and every 6 hours; nothing downloads or restarts without a click.
 */
export function useUpdater(): Updater {
  const [current, setCurrent] = useState<string | null>(null);
  const [status, setStatus] = useState<UpdateStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [offer, setOffer] = useState<{ version: string; notes: string | null } | null>(null);
  const updateRef = useRef<Update | null>(null);
  const busyRef = useRef(false);
  const statusRef = useRef(status);
  statusRef.current = status;

  useEffect(() => {
    void getVersion()
      .then(setCurrent)
      .catch(() => undefined);
  }, []);

  const run = useCallback(async (manual: boolean) => {
    // Never replace an offer that is downloading or installing.
    if (busyRef.current || statusRef.current === "downloading" || statusRef.current === "installing") {
      return;
    }
    busyRef.current = true;
    if (manual) {
      setStatus("checking");
      setError(null);
    }
    try {
      const update = await check();
      if (update) {
        updateRef.current = update;
        setOffer({ version: update.version, notes: update.body ?? null });
        setStatus("available");
        setError(null);
      } else if (manual || statusRef.current !== "available") {
        setStatus(manual ? "uptodate" : "idle");
      }
    } catch (cause) {
      // Automatic checks fail quietly; a click shows why.
      if (manual) {
        setStatus("error");
        setError(friendly(cause));
      }
    } finally {
      busyRef.current = false;
    }
  }, []);

  useEffect(() => {
    const first = window.setTimeout(() => void run(false), FIRST_CHECK_MS);
    const every = window.setInterval(() => void run(false), INTERVAL_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, [run]);

  const install = useCallback(() => {
    const update = updateRef.current;
    if (!update || statusRef.current === "downloading" || statusRef.current === "installing") return;
    setStatus("downloading");
    setProgress(0);
    setError(null);
    let total = 0;
    let received = 0;
    void (async () => {
      try {
        await update.downloadAndInstall((event) => {
          if (event.event === "Started") {
            total = event.data.contentLength ?? 0;
            setProgress(total > 0 ? 0 : null);
          } else if (event.event === "Progress") {
            received += event.data.chunkLength;
            if (total > 0) setProgress(Math.min(1, received / total));
          } else if (event.event === "Finished") {
            setStatus("installing");
            setProgress(1);
          }
        });
        // On Windows the installer usually closes the app itself; otherwise restart.
        await relaunch();
      } catch (cause) {
        setStatus("error");
        setError(
          /signature/i.test(String(cause))
            ? friendly(cause)
            : "The update couldn't be installed. Try again in a moment.",
        );
      }
    })();
  }, []);

  return {
    current,
    status,
    version: offer?.version ?? null,
    notes: offer?.notes ?? null,
    progress,
    error,
    dismissed,
    checkNow: () => void run(true),
    install,
    dismiss: () => setDismissed(true),
  };
}
