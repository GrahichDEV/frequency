import type { Updater } from "../lib/useUpdater";
import { DownloadIcon } from "./Icons";

/** Non-blocking offer in the corner: Update now / Later. Nothing happens without a click. */
export function UpdateBanner({ updater }: { updater: Updater }) {
  const { status, version, progress, error, dismissed } = updater;
  const busy = status === "downloading" || status === "installing";
  const failed = status === "error" && Boolean(version);
  if (!version || (!busy && status !== "available" && !failed) || (dismissed && !busy)) return null;

  return (
    <div className="update-banner" role="status">
      <span className="update-icon">
        <DownloadIcon size={16} />
      </span>
      <div className="update-text">
        <span className="update-title">
          {status === "installing"
            ? `Installing Frequency ${version}…`
            : status === "downloading"
              ? `Downloading Frequency ${version}…`
              : `Frequency ${version} is available`}
        </span>
        {busy ? (
          <span className="update-bar" aria-hidden="true">
            <span
              className={progress === null ? "is-indeterminate" : ""}
              style={progress === null ? undefined : { width: `${Math.round(progress * 100)}%` }}
            />
          </span>
        ) : failed ? (
          <span className="update-sub is-error">{error}</span>
        ) : (
          <span className="update-sub">The app restarts once it's installed.</span>
        )}
      </div>
      {!busy ? (
        <div className="update-actions">
          <button type="button" className="btn btn-accent btn-sm" onClick={updater.install}>
            {failed ? "Try again" : "Update now"}
          </button>
          <button type="button" className="btn btn-quiet btn-sm" onClick={updater.dismiss}>
            Later
          </button>
        </div>
      ) : null}
    </div>
  );
}
