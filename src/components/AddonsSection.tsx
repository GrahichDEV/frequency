import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "../api";
import { useAddons } from "../lib/addons";
import type { AddonInfo, AddonPreview, AddonSettingSpec } from "../types";
import { Dropdown } from "./Dropdown";
import { AlertIcon, CloseIcon, GearIcon, PlusIcon, Spinner } from "./Icons";
import { Switch } from "./Switch";

/** What each known capability means, in words a listener understands. */
const CAPABILITY_WORDS: Record<string, string> = {
  example: "Shows an example message here in Settings.",
  "link-player": "Plays links you paste without saving files. They show up in your library with a cloud.",
  "remote-access":
    "Lets the Frequency phone app reach your library from anywhere. Gets the address and key of Listen on your phone.",
};

const TRUST_WARNING =
  "Add-ons are programs from third parties. They run on your PC with the same rights as Frequency. Only install add-ons you trust.";

function errorText(reason: unknown): string {
  return typeof reason === "string" ? reason : "Something went wrong.";
}

/** Settings → Add-ons: installed add-ons, their switches and settings, and installing new ones. */
export function AddonsSection() {
  const { installed, loaded, refresh } = useAddons();
  const [picking, setPicking] = useState(false);
  const [preview, setPreview] = useState<{ path: string; info: AddonPreview } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const choose = async () => {
    if (picking) return;
    setPicking(true);
    setError(null);
    try {
      const picked = await open({
        multiple: false,
        filters: [{ name: "Frequency add-on", extensions: ["zip"] }],
      });
      if (typeof picked !== "string" || !picked) return;
      setPreview({ path: picked, info: await api.addonsInspect(picked) });
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setPicking(false);
    }
  };

  return (
    <section className="set-card">
      <h2 className="set-card-title">Add-ons</h2>
      <p className="set-card-sub">
        Add-ons are separate programs that add features to Frequency. They run on this PC while
        Frequency is open, and you can turn each one off or remove it at any time.
      </p>

      {installed.length > 0 ? (
        <ul className="addon-list">
          {installed.map((addon) => (
            <AddonRow key={addon.id} addon={addon} onChanged={refresh} />
          ))}
        </ul>
      ) : loaded ? (
        <p className="addon-empty">No add-ons installed yet.</p>
      ) : null}

      {error ? <p className="acct-status is-error">{error}</p> : null}

      <div className="set-actions">
        <button type="button" className="btn btn-accent btn-sm" onClick={() => void choose()} disabled={picking}>
          <PlusIcon size={14} />
          {picking ? "Opening…" : "Install add-on…"}
        </button>
      </div>

      {preview ? (
        <AddonInstallSheet
          path={preview.path}
          info={preview.info}
          onClose={() => setPreview(null)}
          onInstalled={() => {
            setPreview(null);
            void refresh();
          }}
        />
      ) : null}
    </section>
  );
}

function statusLabel(addon: AddonInfo): { text: string; tone: string } {
  if (!addon.enabled) return { text: "Off", tone: "off" };
  switch (addon.status) {
    case "running":
      return { text: "Running", tone: "on" };
    case "starting":
      return { text: "Starting…", tone: "busy" };
    case "failed":
      return { text: "Failed", tone: "error" };
    default:
      return { text: "Stopped", tone: "off" };
  }
}

function AddonRow({ addon, onChanged }: { addon: AddonInfo; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [deleteData, setDeleteData] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const status = statusLabel(addon);
  const running = addon.enabled && addon.status === "running";
  const showsExample = running && addon.capabilities.includes("example");
  const settingsKey = JSON.stringify(addon.settings);

  // Capability "example": the add-on's greeting proves the round trip.
  useEffect(() => {
    if (!showsExample) {
      setMessage(null);
      return;
    }
    let cancelled = false;
    api
      .addonsCall<{ message?: string }>(addon.id, "GET", "/v1/hello")
      .then((answer) => {
        if (!cancelled) setMessage(typeof answer?.message === "string" ? answer.message : null);
      })
      .catch((reason) => {
        if (!cancelled) setMessage(`Couldn't reach the add-on: ${errorText(reason)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [addon.id, showsExample, settingsKey]);

  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      await onChanged();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  const saveSetting = (key: string, value: unknown) =>
    run(() => api.addonsSetSettings(addon.id, { ...addon.settings, [key]: value }));

  return (
    <li className="addon">
      <div className="addon-head">
        <span className="addon-badge" aria-hidden="true">
          {addon.name.slice(0, 1).toUpperCase()}
        </span>
        <div className="addon-text">
          <span className="addon-name">
            {addon.name}
            {addon.version ? <span className="addon-version">{addon.version}</span> : null}
          </span>
          {addon.author ? <span className="addon-author">by {addon.author}</span> : null}
        </div>
        <span className={`addon-pill is-${status.tone}`}>
          {addon.status === "starting" && addon.enabled ? <Spinner size={11} /> : null}
          {status.text}
        </span>
        <button
          type="button"
          className={`icon-btn ${showSettings ? "is-active" : ""}`}
          aria-label={`Settings for ${addon.name}`}
          aria-expanded={showSettings}
          onClick={() => setShowSettings((value) => !value)}
        >
          <GearIcon size={15} />
        </button>
        <label className="addon-toggle" title={addon.enabled ? "Turn off" : "Turn on"}>
          <input
            type="checkbox"
            role="switch"
            aria-label={`${addon.name} on`}
            checked={addon.enabled}
            disabled={busy}
            onChange={(event) => {
              const on = event.target.checked;
              void run(() => api.addonsSetEnabled(addon.id, on));
            }}
          />
          <span className="set-switch-track" aria-hidden="true" />
        </label>
      </div>

      {addon.description ? <p className="addon-desc">{addon.description}</p> : null}

      {addon.warnings.map((warning) => (
        <p key={warning} className="addon-note">
          {warning}
        </p>
      ))}

      {showsExample && message ? (
        <div className="addon-example" role="status">
          <span className="set-label">Message from {addon.name}</span>
          <span className="addon-example-text">{message}</span>
        </div>
      ) : null}

      {addon.enabled && addon.status === "failed" ? (
        <div className="addon-failure">
          <p className="addon-failure-text">
            <AlertIcon size={14} />
            {addon.error ?? "The add-on stopped."}
          </p>
          {addon.log.length > 0 ? <pre className="addon-log">{addon.log.join("\n")}</pre> : null}
        </div>
      ) : null}

      {showSettings ? (
        <div className="addon-settings">
          {addon.settingsSchema.length === 0 ? (
            <p className="addon-empty">This add-on has no settings.</p>
          ) : (
            addon.settingsSchema.map((spec) => (
              <AddonField
                key={spec.key}
                spec={spec}
                value={addon.settings[spec.key]}
                disabled={busy}
                onSave={(value) => void saveSetting(spec.key, value)}
              />
            ))
          )}

          {removing ? (
            <div className="addon-remove">
              <p className="addon-remove-title">Remove {addon.name}?</p>
              <label className="addon-check">
                <input type="checkbox" checked={deleteData} onChange={(event) => setDeleteData(event.target.checked)} />
                <span>Also delete its settings and saved data</span>
              </label>
              <div className="set-actions">
                <button type="button" className="btn btn-quiet btn-sm" onClick={() => setRemoving(false)} disabled={busy}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={busy}
                  onClick={() => void run(() => api.addonsRemove(addon.id, !deleteData))}
                >
                  {busy ? "Removing…" : "Remove"}
                </button>
              </div>
            </div>
          ) : (
            <div className="addon-settings-foot">
              {addon.homepage ? (
                <button
                  type="button"
                  className="addon-link"
                  onClick={() => void openUrl(addon.homepage as string).catch(() => setError("Couldn't open the link."))}
                >
                  Website
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-quiet btn-sm"
                onClick={() => {
                  setDeleteData(false);
                  setRemoving(true);
                }}
              >
                Remove…
              </button>
            </div>
          )}
        </div>
      ) : null}

      {error ? <p className="acct-status is-error">{error}</p> : null}
    </li>
  );
}

function AddonField({
  spec,
  value,
  disabled,
  onSave,
}: {
  spec: AddonSettingSpec;
  value: unknown;
  disabled: boolean;
  onSave: (value: unknown) => void;
}) {
  const [draft, setDraft] = useState(typeof value === "string" ? value : "");
  useEffect(() => setDraft(typeof value === "string" ? value : ""), [value]);

  if (spec.type === "bool") {
    return (
      <Switch
        label={spec.label}
        hint={spec.hint ?? ""}
        checked={value === true}
        disabled={disabled}
        onChange={(on) => onSave(on)}
      />
    );
  }

  const commit = () => {
    if (draft !== value) onSave(draft);
  };

  return (
    <div className="addon-field">
      <span className="set-switch-text">
        <span className="set-switch-label">{spec.label}</span>
        {spec.hint ? <span className="set-switch-hint">{spec.hint}</span> : null}
      </span>
      {spec.type === "choice" ? (
        <Dropdown
          value={typeof value === "string" ? value : ""}
          options={spec.options ?? []}
          onChange={(next) => onSave(next)}
          ariaLabel={spec.label}
          disabled={disabled}
        />
      ) : (
        <input
          className="addon-input"
          value={draft}
          maxLength={2000}
          aria-label={spec.label}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
            if (event.key === "Escape") setDraft(typeof value === "string" ? value : "");
          }}
        />
      )}
    </div>
  );
}

/** Confirmation before installing: who made it, what it can do, and the trust warning. */
function AddonInstallSheet({
  path,
  info,
  onClose,
  onInstalled,
}: {
  path: string;
  info: AddonPreview;
  onClose: () => void;
  onInstalled: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const update = info.installedVersion !== null;

  useEffect(() => {
    sheetRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, busy]);

  const install = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.addonsInstall(path, info.id);
      onInstalled();
    } catch (reason) {
      setError(errorText(reason));
      setBusy(false);
    }
  };

  const sub = [`Version ${info.version}`, info.author ? `by ${info.author}` : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      className="pls-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="pls-sheet addon-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={`Install ${info.name}`}
        tabIndex={-1}
        ref={sheetRef}
      >
        <header className="pls-head">
          <div className="pls-head-text">
            <span className="pls-kicker">{update ? "Update add-on" : "Install add-on"}</span>
            <h2 className="pls-title">{info.name}</h2>
            <span className="pls-sub">
              {sub}
              {update ? ` · replaces ${info.installedVersion}` : ""}
            </span>
          </div>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose} disabled={busy}>
            <CloseIcon size={16} />
          </button>
        </header>

        <div className="addon-sheet-body">
          {info.description ? <p className="addon-sheet-desc">{info.description}</p> : null}

          <div className="addon-sheet-block">
            <span className="set-label">What it can do</span>
            {info.capabilities.length > 0 ? (
              <ul className="addon-caps">
                {info.capabilities.map((capability) => (
                  <li key={capability}>{CAPABILITY_WORDS[capability] ?? capability}</li>
                ))}
              </ul>
            ) : (
              <p className="addon-sheet-text">Nothing this version of Frequency shows yet; it only runs in the background.</p>
            )}
            {info.warnings.map((warning) => (
              <p key={warning} className="addon-note">
                {warning}
              </p>
            ))}
          </div>

          {info.homepage ? (
            <div className="addon-sheet-block">
              <span className="set-label">Website</span>
              <button
                type="button"
                className="addon-link addon-homepage"
                onClick={() => void openUrl(info.homepage as string).catch(() => setError("Couldn't open the link."))}
              >
                {info.homepage}
              </button>
            </div>
          ) : null}

          <div className="addon-trust" role="note">
            <AlertIcon size={16} />
            <p>{TRUST_WARNING}</p>
          </div>

          {error ? <p className="acct-status is-error">{error}</p> : null}
        </div>

        <footer className="pls-foot">
          <span className="pls-hint" />
          <button type="button" className="btn btn-quiet btn-sm" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-accent btn-sm addon-install" onClick={() => void install()} disabled={busy}>
            {busy ? <Spinner size={13} /> : null}
            {busy ? "Installing…" : update ? "Update" : "Install"}
          </button>
        </footer>
      </div>
    </div>
  );
}
