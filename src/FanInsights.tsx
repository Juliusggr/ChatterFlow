import { listen } from "@tauri-apps/api/event";
import { ChevronDown, PanelRightClose, Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { errorMessage, setInsightsOpen } from "./api";
import { OnlineFans } from "./messages/OnlineFans";
import {
  invalidateFanSpend,
  loadFanNote,
  loadFanSpend,
  saveFanNote,
  subscribeFanNote,
  type FanSpendBreakdown,
} from "./agency";

type InsightsTab = "insights" | "sales" | "notes" | "online";

const TABS: { id: InsightsTab; label: string }[] = [
  { id: "insights", label: "Insights" },
  { id: "sales", label: "Ventas" },
  { id: "notes", label: "Notas" },
  { id: "online", label: "En línea" },
];

const NOTES_AUTOSAVE_MS = 1200;

export function FanInsightsPanel({ modelId }: { modelId: string }) {
  const [ofFanId, setOfFanId] = useState("");
  const [notes, setNotes] = useState("");
  const [spend, setSpend] = useState<FanSpendBreakdown | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<InsightsTab>("insights");
  const [openSections, setOpenSections] = useState({ spending: true, subscription: true });
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");

  // Latest values for the autosave flush (blur / debounce / fan switch / unmount).
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const dirtyRef = useRef(false);
  const savedTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const stops: { current: Array<() => void> } = { current: [] };
    let alive = true;
    const onFan = (event: { payload: { modelId: string; ofFanId: string } }) => {
      if (event.payload.modelId !== modelId || !event.payload.ofFanId) return;
      setOfFanId(event.payload.ofFanId);
    };
    void listen<{ modelId: string; ofFanId: string }>("fan-selected", onFan)
      .then((stop) => {
        if (alive) stops.current.push(stop);
        else stop();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      stops.current.forEach((stop) => stop());
    };
  }, [modelId]);

  useEffect(() => {
    if (!modelId || !ofFanId) {
      if (!ofFanId) {
        setNotes("");
        setSpend(null);
      }
      return;
    }
    let alive = true;
    void loadFanNote(modelId, ofFanId)
      .then((remote) => {
        if (!alive) return;
        dirtyRef.current = false;
        setNotes(remote);
      })
      .catch(() => undefined);
    void loadFanSpend(modelId, ofFanId)
      .then((next) => {
        if (!alive) return;
        if (next && (next.totalSpendGross > 0 || next.totalEarnedNet > 0 || next.lastSpendAt)) setSpend(next);
        else setSpend(null);
      })
      .catch(() => {
        if (alive) setSpend(null);
      });
    return () => {
      alive = false;
    };
  }, [modelId, ofFanId]);

  useEffect(() => {
    if (!modelId || !ofFanId) return;
    let alive = true;
    const stop = subscribeFanNote(modelId, ofFanId, (remote) => {
      if (dirtyRef.current) return; // never overwrite text the user is still typing
      setNotes(remote);
    });
    let stopInsights = () => {};
    void listen<{ modelId?: string; ofFanId?: string }>("fan-insights-changed", (event) => {
      const payload = event.payload;
      if (!payload?.modelId || !payload?.ofFanId) return;
      invalidateFanSpend(payload.modelId, payload.ofFanId);
      if (!alive || payload.modelId !== modelId || payload.ofFanId !== ofFanId) return;
      void loadFanSpend(modelId, ofFanId)
        .then((next) => {
          if (!alive) return;
          if (next && (next.totalSpendGross > 0 || next.totalEarnedNet > 0 || next.lastSpendAt)) setSpend(next);
          else setSpend(null);
        })
        .catch(() => undefined);
    })
      .then((unlisten) => {
        if (alive) stopInsights = unlisten;
        else unlisten();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      stop();
      stopInsights();
    };
  }, [modelId, ofFanId]);

  useEffect(() => {
    setOfFanId("");
    setNotes("");
    setSpend(null);
    dirtyRef.current = false;
  }, [modelId]);

  const persistNotes = useCallback(
    async (fanId: string, text: string) => {
      if (!fanId) return;
      dirtyRef.current = false;
      setSaveState("saving");
      try {
        await saveFanNote({ modelId, fanPlatformId: fanId, fanUsername: "", notes: text });
        setSaveState("saved");
        setError(null);
        window.clearTimeout(savedTimer.current);
        savedTimer.current = window.setTimeout(() => setSaveState("idle"), 2500);
      } catch (caught) {
        dirtyRef.current = true;
        setSaveState("idle");
        setError(errorMessage(caught));
      }
    },
    [modelId],
  );

  // Debounced autosave while typing.
  useEffect(() => {
    if (!ofFanId || !dirtyRef.current) return;
    const timer = window.setTimeout(() => {
      if (dirtyRef.current) void persistNotes(ofFanId, notes);
    }, NOTES_AUTOSAVE_MS);
    return () => window.clearTimeout(timer);
  }, [notes, ofFanId, persistNotes]);

  // Flush pending text when switching fan or closing the panel.
  useEffect(() => {
    const fanId = ofFanId;
    return () => {
      if (fanId && dirtyRef.current) void persistNotes(fanId, notesRef.current);
    };
  }, [ofFanId, persistNotes]);

  useEffect(() => () => window.clearTimeout(savedTimer.current), []);

  const toggleSection = (key: "spending" | "subscription") =>
    setOpenSections((current) => ({ ...current, [key]: !current[key] }));

  return (
    <aside
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      style={{
        background: "var(--bg-surface)",
        color: "var(--text-primary)",
        fontFamily: "var(--font-ui)",
      }}
    >
      <header
        className="flex flex-wrap items-center justify-between gap-1 px-3 py-3"
        style={{ borderBottom: "1px solid var(--border-subtle)" }}
      >
        <div className="flex items-center gap-2">
          <Sparkles size={16} strokeWidth={2} style={{ color: "var(--text-secondary)" }} />
          <h1 className="text-sm font-semibold tracking-tight">Fan Insights</h1>
        </div>
        <div className="flex items-center gap-2">
          {tab === "online" ? null : ofFanId ? (
            <span className="cf-badge cf-badge-brand text-xs font-medium tabular-nums">Fan #{ofFanId}</span>
          ) : (
            <span className="cf-badge cf-badge-neutral text-xs">Sin fan activo</span>
          )}
          <button
            type="button"
            title="Ocultar Fan Insights"
            aria-label="Ocultar Fan Insights"
            className="cf-btn-ghost !h-8 !px-2.5 !text-xs"
            onClick={() => void setInsightsOpen(false)}
          >
            <PanelRightClose size={14} strokeWidth={2} />
            Ocultar
          </button>
        </div>
      </header>

      {error ? (
        <div
          role="alert"
          className="m-3 rounded-xl px-3 py-2 text-xs"
          style={{
            background: "var(--status-danger-bg)",
            color: "var(--status-danger)",
            border: "1px solid var(--danger-border)",
          }}
        >
          {error}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === "online" && <OnlineFans key={modelId} modelId={modelId} selectedId={ofFanId} />}
        {tab === "insights" ? (
          <>
            <Section title="Spending behavior" open={openSections.spending} onToggle={() => toggleSection("spending")}>
              <div className="grid grid-cols-2 gap-4">
                <BigStat label="Total spend" value={money(spend?.totalSpendGross ?? 0)} />
                <BigStat label="Last spend" value={spend?.lastSpendAt ? when(spend.lastSpendAt) : "—"} small />
              </div>
              <dl className="mt-4 flex flex-col">
                <Row label="PPV" value={money(spend?.ppvSpent ?? 0)} />
                <Row label="Tips" value={money(spend?.tipSpent ?? 0)} />
                <Row label="Highest spend" value={money(spend?.highestSpend ?? 0)} />
              </dl>
            </Section>

            <Section title="Subscription" open={openSections.subscription} onToggle={() => toggleSection("subscription")}>
              <dl className="flex flex-col">
                <Row label="Status" value="Unknown" />
                <Row label="Gastado en suscripciones" value={money(spend?.subSpent ?? 0)} />
                <Row label="Duración" value="Unknown" />
                <Row label="Auto-renewal" value="Unknown" />
              </dl>
            </Section>
          </>
        ) : null}

        {tab === "sales" ? (
          <div className="px-4 py-4">
            <dl className="flex flex-col">
              <Row label="Gasto bruto" value={money(spend?.totalSpendGross ?? 0)} strong />
              <Row label="Ingreso neto" value={money(spend?.totalEarnedNet ?? 0)} strong />
              <Row label="PPV" value={money(spend?.ppvSpent ?? 0)} />
              <Row label="Propinas" value={money(spend?.tipSpent ?? 0)} />
              <Row label="Suscripciones" value={money(spend?.subSpent ?? 0)} />
              <Row label="Otros" value={money(spend?.otherSpent ?? 0)} />
            </dl>
            <p className="mt-4 text-xs leading-relaxed" style={{ color: "var(--text-muted)" }}>
              El bruto es lo que pagó el fan. El neto es lo que quedó en las transacciones después de la comisión de OnlyFans.
            </p>
          </div>
        ) : null}

        {tab === "notes" ? (
          <div className="flex h-full min-h-[240px] flex-col gap-2 px-4 py-4">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="fan-notes"
                className="text-xs font-semibold uppercase tracking-wider"
                style={{ color: "var(--text-muted)" }}
              >
                Notas del fan
              </label>
              <span
                aria-live="polite"
                className="text-xs font-medium"
                style={{ color: saveState === "saved" ? "var(--status-success)" : "var(--text-muted)" }}
              >
                {saveState === "saving" ? "Guardando…" : saveState === "saved" ? "Guardado ✓" : ""}
              </span>
            </div>
            <textarea
              id="fan-notes"
              value={notes}
              disabled={!ofFanId}
              placeholder={
                ofFanId ? "Escribe notas o preferencias sobre este fan…" : "Selecciona un fan para escribir notas"
              }
              className="cf-input min-h-0 w-full flex-1 resize-none p-3 leading-relaxed"
              style={{ fontSize: "0.875rem" }}
              onChange={(event) => {
                dirtyRef.current = true;
                setNotes(event.target.value);
              }}
              onBlur={() => {
                if (ofFanId && dirtyRef.current) void persistNotes(ofFanId, notes);
              }}
            />
          </div>
        ) : null}
      </div>

      <nav
        aria-label="Secciones de Fan Insights"
        className="grid shrink-0 grid-cols-4 gap-0.5 p-1.5"
        style={{ borderTop: "1px solid var(--border-subtle)", background: "var(--bg-sidebar)" }}
      >
        {TABS.map((item) => {
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={active}
              className="rounded-lg px-0.5 py-2 text-xs font-medium transition-colors"
              style={
                active
                  ? { background: "var(--action-primary-bg)", color: "var(--action-primary-fg)" }
                  : { background: "transparent", color: "var(--text-secondary)" }
              }
              onClick={() => setTab(item.id)}
            >
              {item.id === "online" && <span aria-hidden className="mr-1 inline-block size-1.5 rounded-full bg-[var(--status-success)] align-middle" />}
              {item.label}
            </button>
          );
        })}
      </nav>
    </aside>
  );
}

function Section({
  title,
  open,
  onToggle,
  children,
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <section style={{ borderBottom: "1px solid var(--border-subtle)" }}>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center justify-between px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider transition-colors hover:bg-[var(--bg-surface-subtle)]"
        style={{ color: "var(--text-muted)" }}
      >
        {title}
        <ChevronDown
          size={14}
          className="transition-transform duration-150"
          style={{ transform: open ? "rotate(180deg)" : "rotate(0deg)" }}
          aria-hidden="true"
        />
      </button>
      {open ? <div className="px-4 pb-4">{children}</div> : null}
    </section>
  );
}

function BigStat({ label, value, small = false }: { label: string; value: string; small?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
        {label}
      </dt>
      <dd
        className={`mt-1 font-semibold tabular-nums tracking-[-0.025em] ${small ? "text-base leading-snug" : "text-2xl"}`}
        style={{ color: "var(--text-primary)" }}
      >
        {value}
      </dd>
    </div>
  );
}

function Row({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <div
      className="flex items-center justify-between gap-3 py-2 text-sm"
      style={{ borderBottom: "1px solid var(--border-subtle)" }}
    >
      <dt style={{ color: "var(--text-secondary)" }}>{label}</dt>
      <dd className={`tabular-nums ${strong ? "font-semibold" : "font-medium"}`} style={{ color: "var(--text-primary)" }}>
        {value}
      </dd>
    </div>
  );
}

function money(amount: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(amount);
}

function when(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("es", { dateStyle: "medium", timeStyle: "short" }).format(date);
}
