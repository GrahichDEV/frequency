import { useCallback, useEffect, useMemo, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import qrcode from "qrcode-generator";
import { CheckIcon, CopyIcon, FolderIcon, PlusIcon, TrashIcon } from "./Icons";
import type { Updater } from "../lib/useUpdater";
import { api } from "../api";
import type { FirewallStatus, PhoneStatus, RemotePhone, RemoteStatus } from "../types";
import { Switch } from "./Switch";
import { AddonsSection } from "./AddonsSection";
import { useAddons } from "../lib/addons";

interface Props {
  /** First run shows a two-step welcome instead of the settings page. */
  firstRun: boolean;
  mediaDir: string | null;
  defaultDir: string;
  onChange: (path: string) => Promise<void> | void;
  /** Bring an existing library.json into the folder. */
  onImport?: (file: string) => Promise<void> | void;
  onReveal: (path: string) => void;
  onClose: () => void;
  /** Extra folders indexed by the library scanner. */
  sources?: { path: string; available: boolean; files: number }[];
  onAddSource?: (path: string) => Promise<void> | void;
  onRemoveSource?: (path: string) => Promise<void> | void;
  onRescan?: () => Promise<void> | void;
  scanning?: boolean;
  /** Desktop overlay shown while Frequency sits in the tray. */
  miniPlayer?: {
    enabled: boolean;
    video: boolean;
    onEnabledChange: (on: boolean) => void;
    onVideoChange: (on: boolean) => void;
  };
  /** "Listening to Frequency" on the user's Discord profile. */
  discord?: {
    /** False when this build has no Discord application id. */
    configured: boolean;
    enabled: boolean;
    onChange: (on: boolean) => void;
  };
  /** Version + "Check for updates". */
  updater?: Updater;
}

export function SettingsView({
  firstRun,
  mediaDir,
  defaultDir,
  onChange,
  onImport,
  onReveal,
  onClose,
  sources = [],
  onAddSource,
  onRemoveSource,
  onRescan,
  scanning = false,
  miniPlayer,
  discord,
  updater,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<1 | 2>(1);
  const [chosenDir, setChosenDir] = useState<string | null>(null);
  const current = mediaDir ?? defaultDir;

  const choose = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const picked = await open({ directory: true, multiple: false, defaultPath: current });
      if (typeof picked !== "string" || !picked) return;
      if (firstRun) {
        setChosenDir(picked);
        setStep(2);
      } else {
        await onChange(picked);
      }
    } finally {
      setBusy(false);
    }
  };

  const addFolder = async () => {
    if (busy || !onAddSource) return;
    setBusy(true);
    try {
      const picked = await open({ directory: true, multiple: false });
      if (typeof picked === "string" && picked) await onAddSource(picked);
    } finally {
      setBusy(false);
    }
  };

  const pickLibraryFile = async () => {
    if (busy || !onImport || !chosenDir) return;
    setBusy(true);
    try {
      const picked = await open({
        multiple: false,
        filters: [{ name: "Library", extensions: ["json"] }],
      });
      if (typeof picked === "string" && picked) {
        await onChange(chosenDir);
        await onImport(picked);
      }
    } finally {
      setBusy(false);
    }
  };

  if (firstRun) {
    const steps = (
      <div className="onb-steps" aria-hidden="true">
        <span className={`onb-step ${step === 1 ? "is-on" : "is-done"}`}>1</span>
        <span className="onb-step-line" />
        <span className={`onb-step ${step === 2 ? "is-on" : ""}`}>2</span>
      </div>
    );

    if (step === 1) {
      return (
        <div className="onboarding">
          <div className="onb-card">
            {steps}
            <h1 className="onb-title">Where should your media live?</h1>
            <p className="onb-text">
              Videos, MP3s, the library index and the artist pictures all live in one folder, so you
              can copy it to another machine and keep everything.
            </p>

            <div className="set-folder">
              <span className="set-folder-icon">
                <FolderIcon size={18} />
              </span>
              <div className="set-folder-text">
                <span className="set-label">Suggested folder</span>
                <code className="set-path">{defaultDir}</code>
              </div>
            </div>

            <div className="onb-actions">
              <button
                type="button"
                className="btn btn-accent"
                onClick={() => {
                  setChosenDir(defaultDir);
                  setStep(2);
                }}
                disabled={!defaultDir}
              >
                Use this folder
              </button>
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => void choose()}
                disabled={busy}
              >
                {busy ? "Choosing…" : "Choose another folder…"}
              </button>
            </div>

            <p className="onb-hint">You can change this any time under Settings.</p>
          </div>
        </div>
      );
    }

    return (
      <div className="onboarding">
        <div className="onb-card">
          {steps}
          <h1 className="onb-title">Have you used Frequency before?</h1>
          <p className="onb-text">
            If you already have a library, import its <code>library.json</code> and every track plus
            playlist comes back. Files that are not in the folder yet can be re-downloaded.
          </p>

          <div className="set-folder">
            <span className="set-folder-icon">
              <FolderIcon size={18} />
            </span>
            <div className="set-folder-text">
              <span className="set-label">Saving to</span>
              <code className="set-path">{chosenDir ?? defaultDir}</code>
            </div>
          </div>

          <div className="onb-actions">
            <button
              type="button"
              className="btn btn-accent"
              onClick={() => void pickLibraryFile()}
              disabled={busy || !onImport}
            >
              {busy ? "Importing…" : "Import library.json…"}
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => void onChange(chosenDir ?? defaultDir)}
              disabled={busy}
            >
              Start fresh
            </button>
          </div>

          <button type="button" className="onb-back" onClick={() => setStep(1)}>
            ← Back to folder
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="settings">
      <header className="set-head">
        <h1 className="set-title">Settings</h1>
        <button type="button" className="btn btn-quiet btn-sm" onClick={onClose}>
          Done
        </button>
      </header>

      <section className="set-card">
        <h2 className="set-card-title">Library</h2>
        <p className="set-card-sub">
          Everything the app knows about lives in this folder: the media files,{" "}
          <code>library.json</code>, <code>artists.json</code> and the cached artist pictures.
          Point the app at another folder to switch libraries.
        </p>

        <div className="set-folder">
          <span className="set-folder-icon">
            <FolderIcon size={18} />
          </span>
          <div className="set-folder-text">
            <span className="set-label">Library folder</span>
            <code className="set-path">{current}</code>
          </div>
        </div>

        <div className="set-actions">
          <button type="button" className="btn btn-quiet btn-sm" onClick={() => onReveal(current)}>
            Open folder
          </button>
          <button
            type="button"
            className="btn btn-accent btn-sm"
            onClick={() => void choose()}
            disabled={busy}
          >
            {busy ? "Choosing…" : "Change folder…"}
          </button>
        </div>
      </section>

      <section className="set-card">
        <h2 className="set-card-title">Folders</h2>
        <p className="set-card-sub">
          Any folder you add is indexed by the library — local disks, external drives, or network
          shares like <code>\\\\nas\\media</code>. Files found there play, sort and tag like
          downloads; they simply can’t be re-downloaded.
        </p>

        <ul className="set-sources">
          {sources.map((source) => (
            <li key={source.path} className={source.available ? "" : "is-off"}>
              <span className="set-source-icon">
                <FolderIcon size={15} />
              </span>
              <span className="set-source-text">
                <code>{source.path}</code>
                <span className="set-source-meta">
                  {source.available
                    ? `${source.files} ${source.files === 1 ? "file" : "files"}`
                    : "not reachable"}
                </span>
              </span>
              {onRemoveSource ? (
                <button
                  type="button"
                  className="icon-btn is-danger"
                  aria-label={`Stop indexing ${source.path}`}
                  onClick={() => void onRemoveSource(source.path)}
                >
                  <TrashIcon size={14} />
                </button>
              ) : null}
            </li>
          ))}
        </ul>

        <div className="set-actions">
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={() => void onRescan?.()}
            disabled={scanning}
          >
            {scanning ? "Scanning…" : "Rescan"}
          </button>
          <button
            type="button"
            className="btn btn-accent btn-sm"
            onClick={() => void addFolder()}
            disabled={busy}
          >
            <PlusIcon size={14} />
            Add folder…
          </button>
        </div>
      </section>

      {miniPlayer ? (
        <section className="set-card">
          <h2 className="set-card-title">Mini player</h2>
          <p className="set-card-sub">
            When you close Frequency to the tray or minimize it while something is loaded, a small
            player stays on the desktop with play/pause, stop and next. Drag it anywhere; it
            remembers the spot.
          </p>
          <Switch
            label="Show mini player when Frequency is in the tray"
            hint="Also while the window is minimized."
            checked={miniPlayer.enabled}
            onChange={miniPlayer.onEnabledChange}
          />
          <Switch
            label="Show video in the mini player"
            hint="Off shows only the controls, also for videos."
            checked={miniPlayer.video}
            disabled={!miniPlayer.enabled}
            onChange={miniPlayer.onVideoChange}
          />
        </section>
      ) : null}

      {discord ? (
        <section className="set-card">
          <h2 className="set-card-title">Discord</h2>
          <p className="set-card-sub">
            {discord.configured
              ? "While something plays, your Discord profile shows “Listening to Frequency” with the title, artwork and time. Needs the Discord desktop app; nothing goes through our servers."
              : "Discord status isn't configured in this build."}
          </p>
          <Switch
            label="Show what I'm playing on Discord"
            hint="Hidden while paused or stopped. Friends see the title and creator."
            checked={discord.configured && discord.enabled}
            disabled={!discord.configured}
            onChange={discord.onChange}
          />
        </section>
      ) : null}

      <PhoneSection />

      <AddonsSection />

      {updater ? <UpdatesSection updater={updater} /> : null}
    </div>
  );
}

/** QR code as crisp SVG modules on a white tile with the standard 4-module quiet zone. */
function QrCode({ text, label = "QR code for the phone link" }: { text: string; label?: string }) {
  const { size, path } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    let d = "";
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) {
        if (qr.isDark(row, col)) d += `M${col + 4} ${row + 4}h1v1h-1z`;
      }
    }
    return { size: count + 8, path: d };
  }, [text]);
  return (
    <svg
      className="phone-qr"
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label={label}
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

/** "Listen on your phone": switch, QR code, link and addresses of the LAN server. */
function PhoneSection() {
  const [status, setStatus] = useState<PhoneStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chosenIp, setChosenIp] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [anywhereOn, setAnywhereOn] = useState(false);

  const refresh = useCallback(() => {
    api
      .phoneStatus()
      .then(setStatus)
      .catch((reason) => setError(String(reason)));
  }, []);

  // Addresses change when the PC joins another network: check again on focus.
  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);

  const run = async (action: () => Promise<PhoneStatus>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setStatus(await action());
      setCopied(false);
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  const addresses = status?.addresses ?? [];
  const address = addresses.find((entry) => entry.ip === chosenIp) ?? addresses[0] ?? null;
  const url =
    status?.enabled && status.port && address
      ? `http://${address.host || address.ip}:${status.port}/?k=${status.urlKey}`
      : null;
  const anywhere = address?.kind === "tailscale";

  const copy = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("Couldn't copy the link.");
    }
  };

  return (
    <section className="set-card">
      <h2 className="set-card-title">Listen on your phone</h2>
      <p className="set-card-sub">
        Play your library on your phone. On the same Wi-Fi the phone's browser is enough: scan the
        code with the camera. With the Frequency app for Android, your phone reaches this PC from
        anywhere.
      </p>
      <Switch
        label="Stream your library to devices on your Wi-Fi"
        hint="Runs while Frequency is open, also from the tray."
        checked={!!status?.enabled}
        disabled={busy || !status}
        onChange={(on) => void run(() => api.phoneSetEnabled(on))}
      />

      {status?.enabled ? (
        url ? (
          <div className="phone-share">
            <div className="phone-qr-tile">
              <QrCode text={url} />
            </div>
            <div className="phone-side">
              <div className="set-folder-text">
                <span className="set-label">Link</span>
                <code className="set-path phone-url">{url}</code>
              </div>
              <div className="phone-buttons">
                <button type="button" className="btn btn-accent btn-sm" onClick={() => void copy()}>
                  {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                  {copied ? "Copied" : "Copy link"}
                </button>
                <button
                  type="button"
                  className="btn btn-quiet btn-sm"
                  onClick={() => void run(() => api.phoneNewKey())}
                  disabled={busy}
                  title="Phones using the current link have to scan the new code"
                >
                  New link
                </button>
              </div>
              {addresses.length > 1 ? (
                <div className="phone-addresses" role="radiogroup" aria-label="Network">
                  {addresses.map((entry) => (
                    <button
                      key={entry.ip}
                      type="button"
                      role="radio"
                      aria-checked={entry.ip === address?.ip}
                      className={`phone-address ${entry.ip === address?.ip ? "is-on" : ""}`}
                      onClick={() => setChosenIp(entry.ip)}
                    >
                      <span>
                        {entry.kind === "tailscale" ? "Anywhere · Tailscale" : entry.name || "Network"}
                      </span>
                      <code>{entry.kind === "tailscale" ? entry.host : entry.ip}</code>
                    </button>
                  ))}
                </div>
              ) : null}
              <ul className="phone-hints">
                {anywhere ? (
                  <>
                    <li>
                      Works from anywhere: the phone needs the Tailscale app, signed in to the same
                      tailnet as this PC.
                    </li>
                    <li>
                      If the phone can't connect, allow Frequency in Windows Firewall for the network
                      Tailscale uses (Windows may treat it as a public network).
                    </li>
                  </>
                ) : (
                  <>
                    <li>The phone has to be on the same Wi-Fi as this PC.</li>
                    <li>
                      If Windows asks whether Frequency may use private networks, allow it (once).
                    </li>
                  </>
                )}
                <li>Keep the PC on and Frequency running; the tray is enough.</li>
                <li>The link is private. Don't share it; "New link" locks out every old one.</li>
              </ul>
            </div>
          </div>
        ) : (
          <p className="acct-status">
            This PC doesn't seem to be on a Wi-Fi or home network right now. Connect it, then come
            back here.
          </p>
        )
      ) : null}

      <PhoneAnywhere onEnabledChange={setAnywhereOn} />

      {status?.enabled ? <RemoteAccess builtInOn={anywhereOn} /> : null}

      {error ? <p className="acct-status is-error">{error}</p> : null}
    </section>
  );
}

function pathLabel(phone: RemotePhone): string {
  const how =
    phone.path === "direct" ? "connected directly" : phone.path === "relay" ? "connected through the relay" : "connecting";
  return phone.rttMs != null && phone.path !== "none" ? `${how} · ${phone.rttMs} ms` : how;
}

/**
 * "Phone app (anywhere)": Frequency's built-in remote access for the Frequency phone app
 * (src-tauri/src/phone/remote). Pairing QR code, connected phones and how they are
 * connected, and the Windows Firewall rule that lets them connect directly.
 */
function PhoneAnywhere({ onEnabledChange }: { onEnabledChange: (on: boolean) => void }) {
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [firewall, setFirewall] = useState<FirewallStatus>("unknown");
  const [firewallBusy, setFirewallBusy] = useState(false);
  const enabled = !!status?.enabled;

  const load = useCallback(
    () =>
      api
        .remoteStatus()
        .then((answer) => {
          setStatus(answer);
          onEnabledChange(answer.enabled);
        })
        .catch((reason) => setError(typeof reason === "string" ? reason : "Something went wrong.")),
    [onEnabledChange],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Connected phones and their path change on their own.
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => void load(), 4000);
    return () => window.clearInterval(timer);
  }, [enabled, load]);

  // Switching on asks Windows for the rule the first time; the user may still be
  // answering that prompt, so look again now and then until it is allowed.
  useEffect(() => {
    if (!enabled || firewall === "allowed") return;
    let alive = true;
    const check = () =>
      api
        .remoteFirewallStatus()
        .then((answer) => alive && setFirewall(answer))
        .catch(() => alive && setFirewall("unknown"));
    void check();
    const timer = window.setInterval(check, 15000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [enabled, firewall]);

  const run = async (action: () => Promise<RemoteStatus>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await action();
      setStatus(answer);
      onEnabledChange(answer.enabled);
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  const dismissNotice = () => {
    setStatus((current) => (current ? { ...current, notice: false } : current));
    void api.remoteDismissNotice();
  };

  const allowFirewall = async () => {
    if (firewallBusy) return;
    setFirewallBusy(true);
    setError(null);
    try {
      setFirewall(await api.remoteFirewallAllow());
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Windows Firewall didn't accept the rule.");
    } finally {
      setFirewallBusy(false);
    }
  };

  const pairing = status?.pairing ?? null;
  const phones = pairing?.phones ?? [];
  const failed = error ?? (!enabled ? status?.error : null) ?? null;

  return (
    <div className="phone-anywhere">
      {status?.notice ? (
        <div className="phone-notice" role="status">
          <span>Remote access is now built in; the add-on was turned off. You can remove it under Add-ons.</span>
          <button type="button" className="btn btn-quiet btn-sm" onClick={dismissNotice}>
            Got it
          </button>
        </div>
      ) : null}

      <Switch
        label="Phone app (anywhere)"
        hint="For the Frequency app on Android: your library over mobile data too, end-to-end encrypted."
        checked={enabled}
        disabled={busy || !status}
        onChange={(on) => void run(() => api.remoteSetEnabled(on))}
      />

      {busy && !enabled ? <p className="acct-status">Starting…</p> : null}

      {enabled && pairing ? (
        <div className="phone-share">
          <div className="phone-qr-tile">
            <QrCode text={pairing.uri} label="Pairing code for the Frequency phone app" />
          </div>
          <div className="phone-side">
            <div className="set-folder-text">
              <span className="set-label">Pair your phone</span>
              <span className="phone-remote-line">
                Open the Frequency app on your phone and scan this code. It connects straight to this
                PC when it can, and through an encrypted relay otherwise.
              </span>
            </div>
            <div className="phone-state">
              <span className={`phone-dot ${pairing.online ? "is-on" : ""}`} aria-hidden="true" />
              {pairing.online ? "Online: your phone can reach this PC." : "Getting online…"}
            </div>
            {phones.length > 0 ? (
              <ul className="phone-list" aria-label="Connected phones">
                {phones.map((phone) => (
                  <li key={phone.id}>
                    <span className={`phone-dot ${phone.path === "direct" ? "is-on" : phone.path === "relay" ? "is-relay" : ""}`} aria-hidden="true" />
                    <span>Phone {phone.id}</span>
                    <span className="phone-list-how">{pathLabel(phone)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="acct-status">No phone connected right now.</p>
            )}
            <div className="phone-buttons">
              {firewall === "blocked" ? (
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  onClick={() => void allowFirewall()}
                  disabled={firewallBusy}
                  title="Windows asks for permission once"
                >
                  {firewallBusy ? "Waiting for Windows…" : "Allow in Windows Firewall"}
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-quiet btn-sm"
                onClick={() => void run(() => api.remoteNewPairing())}
                disabled={busy}
                title="Every paired phone has to scan the new code"
              >
                New pairing code
              </button>
            </div>
            <ul className="phone-hints">
              {firewall === "blocked" ? (
                <li>
                  Windows Firewall blocks direct connections, so phones go through the relay, which is
                  slower. Allow it once to connect directly.
                </li>
              ) : firewall === "allowed" ? (
                <li>Windows Firewall lets phones connect directly.</li>
              ) : null}
              <li>Keep the PC on and Frequency running; the tray is enough.</li>
              <li>
                The code is private: anyone with it can play your library. "New pairing code" signs out
                every paired phone.
              </li>
              <li>
                Relay and lookup run on relay.lagano.dev and dns.lagano.dev. They only pass on encrypted
                traffic and never see your library.
              </li>
            </ul>
          </div>
        </div>
      ) : null}

      {failed ? <p className="acct-status is-error">{failed}</p> : null}
    </div>
  );
}

/** What a `remote-access` add-on reports on `GET /v1/remote/pairing`. */
interface RemotePairing {
  uri: string;
  name: string;
  online: boolean;
  phoneServer: boolean;
  phones: { id: string; client: string; path: "direct" | "relay" | "none"; rttMs: number | null }[];
}

/**
 * The pairing code of a running third-party `remote-access` add-on (another way in, such
 * as a VPN or tunnel). The add-on reaches the phone server itself (Frequency tells it
 * where), so this only shows its QR code, who is connected and how. While the built-in
 * "Phone app (anywhere)" is on, that one wins: this shows a short note instead.
 */
function RemoteAccess({ builtInOn }: { builtInOn: boolean }) {
  const { withCapability } = useAddons();
  const addon = withCapability("remote-access")[0] ?? null;
  const addonId = builtInOn ? null : (addon?.id ?? null);
  const [pairing, setPairing] = useState<RemotePairing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [firewall, setFirewall] = useState<FirewallStatus>("unknown");
  const [firewallBusy, setFirewallBusy] = useState(false);

  // Installing the add-on asks Windows for the rule; check now and again a little later
  // (the user may still be answering that prompt).
  useEffect(() => {
    if (!addonId) return;
    let alive = true;
    const check = () =>
      api
        .addonsFirewallStatus(addonId)
        .then((status) => alive && setFirewall(status))
        .catch(() => alive && setFirewall("unknown"));
    void check();
    const timer = window.setInterval(check, 15000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [addonId]);

  useEffect(() => {
    if (!addonId) {
      setPairing(null);
      return;
    }
    let alive = true;
    const load = () =>
      api
        .addonsCall<RemotePairing>(addonId, "GET", "/v1/remote/pairing")
        .then((answer) => {
          if (!alive) return;
          setPairing(answer);
          setError(null);
        })
        .catch((reason) => alive && setError(typeof reason === "string" ? reason : "The add-on didn't answer."));
    void load();
    // Connected phones and their path change on their own.
    const timer = window.setInterval(load, 4000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [addonId]);

  if (builtInOn && addon) {
    return (
      <p className="acct-status phone-addon-note">
        {addon.name} (add-on) is running too. Phone app (anywhere) is on, so its code isn't shown here.
      </p>
    );
  }
  if (!addonId) return null;

  const renew = async () => {
    if (busy) return;
    setBusy(true);
    try {
      setPairing(await api.addonsCall<RemotePairing>(addonId, "POST", "/v1/remote/pairing/renew"));
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  const allowFirewall = async () => {
    if (firewallBusy) return;
    setFirewallBusy(true);
    setError(null);
    try {
      setFirewall(await api.addonsFirewallAllow(addonId));
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "Windows Firewall didn't accept the rule.");
    } finally {
      setFirewallBusy(false);
    }
  };

  const phones = pairing?.phones ?? [];
  return (
    <div className="phone-share phone-remote">
      <div className="phone-qr-tile">
        {pairing ? <QrCode text={pairing.uri} label="QR code for the Frequency phone app" /> : <div className="phone-qr" />}
      </div>
      <div className="phone-side">
        <div className="set-folder-text">
          <span className="set-label">{addon?.name ?? "Add-on"} (add-on)</span>
          <span className="phone-remote-line">
            Scan this with the app that goes with this add-on. It reaches this PC the add-on's own way.
          </span>
        </div>
        <div className="phone-buttons">
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={() => void renew()}
            disabled={busy || !pairing}
            title="Paired phones have to scan the new code"
          >
            New pairing code
          </button>
          {firewall === "blocked" ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void allowFirewall()}
              disabled={firewallBusy}
              title="Windows asks for permission once"
            >
              {firewallBusy ? "Waiting for Windows…" : "Allow in Windows Firewall"}
            </button>
          ) : null}
        </div>
        <ul className="phone-hints">
          <li>{pairing ? (pairing.online ? "Online and reachable." : "Getting online…") : "Asking the add-on…"}</li>
          {firewall === "blocked" ? (
            <li>
              Windows Firewall blocks direct connections, so phones go through the slower relay. Allow
              it once to connect directly.
            </li>
          ) : firewall === "allowed" ? (
            <li>Windows Firewall lets phones connect directly.</li>
          ) : null}
          {phones.map((phone) => (
            <li key={phone.id}>
              Phone {phone.id} connected,{" "}
              {phone.path === "direct" ? "directly" : phone.path === "relay" ? "through a relay" : "connecting"}
              {phone.rttMs != null ? ` (${phone.rttMs} ms)` : ""}.
            </li>
          ))}
          <li>The code is private like the link: anyone with it can play your library.</li>
        </ul>
        {error ? <p className="acct-status is-error">{error}</p> : null}
      </div>
    </div>
  );
}

function UpdatesSection({ updater }: { updater: Updater }) {
  const { status, version, current, error } = updater;
  const busy = status === "downloading" || status === "installing";
  let line: string;
  if (status === "checking") line = "Checking for updates…";
  else if (status === "uptodate") line = "You're up to date.";
  else if (status === "available") line = `Frequency ${version} is available.`;
  else if (status === "downloading") line = `Downloading Frequency ${version}…`;
  else if (status === "installing") line = `Installing Frequency ${version}…`;
  else if (status === "error") line = error ?? "Couldn't check for updates right now.";
  else line = "Frequency checks for updates by itself and asks before installing one.";

  return (
    <section className="set-card">
      <h2 className="set-card-title">Updates</h2>
      <div className="set-folder">
        <div className="set-folder-text">
          <span className="set-label">Version</span>
          <code className="set-path">{current ?? "…"}</code>
        </div>
      </div>
      <p className={`acct-status ${status === "error" ? "is-error" : ""}`}>{line}</p>
      <div className="set-actions">
        {status === "available" ? (
          <button type="button" className="btn btn-accent btn-sm" onClick={updater.install}>
            Update now
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={updater.checkNow}
            disabled={status === "checking" || busy}
          >
            {status === "checking" ? "Checking…" : "Check for updates"}
          </button>
        )}
      </div>
    </section>
  );
}
