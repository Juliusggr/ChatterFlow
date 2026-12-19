import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { errorMessage } from "../api";
import {
  clockIn,
  clockOut,
  listActiveShifts,
  subscribeShiftStatus,
  type ActiveShift,
} from "../agency";
import { syncDropperShiftRecords } from "../reports/data";
import { TIME_ZONES } from "../reports/timeZone";
import { SHIFT_CHANGED_EVENT, useReportTimeZone } from "../reports/useReportTimeZone";
import { Select } from "./ui";

function formatElapsed(fromIso: string, nowMs: number): string {
  const start = new Date(fromIso).getTime();
  if (!Number.isFinite(start)) return "0m";
  const totalMinutes = Math.max(0, Math.floor((nowMs - start) / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

/**
 * Compact global top bar: section title on the left; sync status, time zone,
 * notifications and the single shift pill (Check In / Check Out) on the right.
 */
export function Topbar({
  title,
  userId,
  syncing,
  notifications,
}: {
  title: string;
  userId: string;
  syncing: { completed: number; total: number } | null;
  notifications: ReactNode;
}) {
  const [timeZone, setTimeZone] = useReportTimeZone();
  const [myShift, setMyShift] = useState<ActiveShift | null>(null);
  const [shiftLoaded, setShiftLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadShift = useCallback(() => {
    void listActiveShifts()
      .then((list) => {
        setMyShift(list.find((item) => item.userId === userId) ?? null);
        setShiftLoaded(true);
      })
      .catch(() => undefined);
  }, [userId]);

  useEffect(() => {
    loadShift();
    const stop = subscribeShiftStatus(userId, loadShift);
    window.addEventListener(SHIFT_CHANGED_EVENT, loadShift);
    return () => {
      stop();
      window.removeEventListener(SHIFT_CHANGED_EVENT, loadShift);
    };
  }, [loadShift, userId]);

  useEffect(() => {
    if (!myShift) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [myShift]);

  function toggleShift() {
    setBusy(true);
    setError(null);
    const action = myShift ? clockOut() : clockIn();
    void action
      .then(() => {
        loadShift();
        window.dispatchEvent(new Event(SHIFT_CHANGED_EVENT));
        void syncDropperShiftRecords();
      })
      .catch((caught) => setError(errorMessage(caught)))
      .finally(() => setBusy(false));
  }

  return (
    <header
      className="flex h-14 shrink-0 items-center justify-between gap-4 px-6"
      style={{ background: "var(--bg-canvas)", borderBottom: "1px solid var(--border-subtle)" }}
    >
      <h1 className="truncate text-base font-semibold tracking-tight" style={{ color: "var(--text-primary)" }}>
        {title}
      </h1>

      <div className="flex shrink-0 items-center gap-2">
        {error ? (
          <span role="alert" className="max-w-56 truncate text-xs" style={{ color: "var(--status-danger)" }} title={error}>
            {error}
          </span>
        ) : null}

        <span
          className="inline-flex h-9 items-center gap-2 rounded-xl px-3 text-xs font-medium tabular-nums"
          style={{
            background: "var(--bg-surface)",
            border: "1px solid var(--border-subtle)",
            color: "var(--text-secondary)",
          }}
          title={syncing ? `Sincronizando cuentas (${syncing.completed}/${syncing.total})` : "Cuentas sincronizadas"}
        >
          {syncing ? (
            <>
              <RefreshCw size={12} className="animate-spin" aria-hidden="true" />
              Sincronizando ({syncing.completed}/{syncing.total})
            </>
          ) : (
            <>
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: "var(--status-success)" }} aria-hidden="true" />
              Sync OK
            </>
          )}
        </span>

        <Select aria-label="Zona horaria" value={timeZone} onChange={(event) => setTimeZone(event.target.value)}>
          {TIME_ZONES.map((zone) => (
            <option key={zone.id} value={zone.id}>
              {zone.label}
            </option>
          ))}
        </Select>

        {notifications}

        {myShift ? (
          <button
            type="button"
            disabled={busy}
            onClick={toggleShift}
            className="inline-flex h-9 items-center gap-2 rounded-xl px-3 text-sm font-medium tabular-nums transition-colors disabled:opacity-50"
            style={{
              background: "var(--bg-surface)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-primary)",
            }}
            title="Hacer Check Out"
          >
            <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
              <span
                className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-70"
                style={{ background: "var(--status-success)" }}
              />
              <span className="relative inline-flex h-2 w-2 rounded-full" style={{ background: "var(--status-success)" }} />
            </span>
            Check Out · {formatElapsed(myShift.clockIn, nowMs)}
          </button>
        ) : (
          <button type="button" disabled={busy || !shiftLoaded} onClick={toggleShift} className="cf-btn-primary">
            Check In
          </button>
        )}
      </div>
    </header>
  );
}
