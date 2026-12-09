import { useCallback, useEffect, useSyncExternalStore } from "react";
import { DEFAULT_TIME_ZONE } from "./timeZone";

const STORAGE_KEY = "cf-report-tz";
const EVENT_NAME = "cf-report-tz-change";

function read(): string {
  return localStorage.getItem(STORAGE_KEY) || DEFAULT_TIME_ZONE;
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) onChange();
  };
  window.addEventListener(EVENT_NAME, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(EVENT_NAME, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** Time zone shared by the Topbar selector, Dashboard and Analytics. */
export function useReportTimeZone(): [string, (timeZone: string) => void] {
  const timeZone = useSyncExternalStore(subscribe, read, () => DEFAULT_TIME_ZONE);
  const setTimeZone = useCallback((next: string) => {
    localStorage.setItem(STORAGE_KEY, next);
    window.dispatchEvent(new Event(EVENT_NAME));
  }, []);
  return [timeZone, setTimeZone];
}

/** Fired by the Topbar after a Check In / Check Out so views can refresh immediately. */
export const SHIFT_CHANGED_EVENT = "cf-shift-changed";

export function useShiftChanged(onChange: () => void): void {
  useEffect(() => {
    window.addEventListener(SHIFT_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(SHIFT_CHANGED_EVENT, onChange);
  }, [onChange]);
}
