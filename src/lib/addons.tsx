import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "../api";
import type { AddonInfo } from "../types";
import { useTauriEvent } from "./useTauriEvent";

/** Capabilities this build knows (mirrors KNOWN_CAPABILITIES in addons/manifest.rs). */
export type AddonCapability = "example" | "link-player" | "remote-access";

interface AddonsContextValue {
  /** Every installed add-on, enabled or not. */
  installed: AddonInfo[];
  /** Enabled add-ons that are running right now. */
  running: AddonInfo[];
  loaded: boolean;
  refresh: () => Promise<void>;
  /** True when a running add-on offers this capability. */
  hasCapability: (capability: AddonCapability) => boolean;
  /** Running add-ons offering this capability, in install order. */
  withCapability: (capability: AddonCapability) => AddonInfo[];
}

const AddonsContext = createContext<AddonsContextValue | null>(null);

/**
 * URL the webview can load an add-on's media from (`<audio src>`, `fetch`):
 * proxied by Frequency with the add-on's token, Range requests included.
 * `path` starts with `/v1/`.
 */
export function addonUrl(id: string, path: string): string {
  const windows = navigator.userAgent.includes("Windows");
  return windows ? `http://addon.localhost/${id}${path}` : `addon://localhost/${id}${path}`;
}

/** Keeps the add-on list in sync with the Rust host (`addons://changed`). */
export function AddonsProvider({ children }: { children: ReactNode }) {
  const [installed, setInstalled] = useState<AddonInfo[]>([]);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setInstalled(await api.addonsList());
    } catch {
      // Keep the last known list; the Settings page shows errors of its own.
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useTauriEvent<null>("addons://changed", () => void refresh());

  const value = useMemo<AddonsContextValue>(() => {
    const running = installed.filter((addon) => addon.enabled && addon.status === "running");
    const withCapability = (capability: AddonCapability) =>
      running.filter((addon) => addon.capabilities.includes(capability));
    return {
      installed,
      running,
      loaded,
      refresh,
      withCapability,
      hasCapability: (capability) => withCapability(capability).length > 0,
    };
  }, [installed, loaded, refresh]);

  return <AddonsContext.Provider value={value}>{children}</AddonsContext.Provider>;
}

export function useAddons(): AddonsContextValue {
  const value = useContext(AddonsContext);
  if (!value) throw new Error("useAddons() needs <AddonsProvider> around the app");
  return value;
}
