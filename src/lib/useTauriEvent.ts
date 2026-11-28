import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";

/**
 * Subscribe to a Tauri event, always calling the latest handler.
 * Safe against the component unmounting before the listener is registered.
 */
export function useTauriEvent<T>(name: string, handler: (payload: T) => void) {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    listen<T>(name, (event) => handlerRef.current(event.payload)).then((off) => {
      if (cancelled) {
        off();
      } else {
        unlisten = off;
      }
    });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [name]);
}
