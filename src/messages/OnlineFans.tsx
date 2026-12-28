import { combinePresence } from "./combinePresence";
import { listen } from "@tauri-apps/api/event";
import { MessageCircle, RefreshCw, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { errorMessage, listChatPresence, listOnlineFans, openFanChat, type MessageTabsState, type OnlineFan } from "../api";

export function OnlineFans({ modelId, selectedId }: { modelId: string; selectedId: string }) {
  const [active, setActive] = useState(true);
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const stop = listen<MessageTabsState>("message-tabs-changed", ({ payload }) => {
      setActive(payload.insightsOpen && payload.activeModelId === modelId);
    });
    const onVisibility = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      void stop.then(unlisten => unlisten());
    };
  }, [modelId]);

  if (!active || !visible) return null;
  return <FanList modelId={modelId} selectedId={selectedId} />;
}

function FanList({ modelId, selectedId }: {
  modelId: string; selectedId: string;
}) {
  const [account, setAccount] = useState<OnlineFan[]>([]);
  const [scanning, setScanning] = useState(false);
  const [updated, setUpdated] = useState("");
  const [query, setQuery] = useState("");
  const [next, setNext] = useState<number | null>(null);
  const [inbox, setInbox] = useState(false);
  const pending = useRef(false);
  const started = useRef(false);
  const mounted = useRef(false);
  const [chats, setChats] = useState<OnlineFan[] | null>(null);
  const [opening, setOpening] = useState("");
  const [error, setError] = useState("");
  const [chatError, setChatError] = useState("");

  // Local WebView snapshot only. This timer never requests a subscriber page.
  useEffect(() => {
    mounted.current = true;
    let stopped = false;
    let timer: number;
    async function refreshChats() {
      try {
        const rows = await listChatPresence(modelId);
        if (stopped) return;
        setChats(rows);
        if (!started.current) void loadPage(0);
      } catch {
        if (stopped) return;
        setChats(null);
        setAccount([]);
        setNext(null);
      } finally {
        if (!stopped) timer = window.setTimeout(refreshChats, 3_000);
      }
    }
    timer = window.setTimeout(refreshChats, 0);
    return () => {
      mounted.current = false;
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [modelId]);

  async function loadPage(offset: number) {
    if (pending.current) return;
    started.current = true;
    pending.current = true;
    setScanning(true);
    setError("");
    try {
      const page = await listOnlineFans(modelId, offset, offset > 0 && inbox);
      if (!mounted.current) return;
      if (page.inbox) {
        const rows = await listChatPresence(modelId);
        if (!mounted.current) return;
        setChats(rows);
      }
      setInbox(page.inbox);
      setNext(page.next);
      setAccount(previous => offset === 0 ? page.fans : combinePresence(previous, page.fans));
      setUpdated(new Date().toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit" }));
    } catch (err) {
      if (mounted.current) setError(errorMessage(err));
    } finally {
      pending.current = false;
      if (mounted.current) setScanning(false);
    }
  }

  const online = combinePresence(account, chats ?? []);
  const term = query.trim().toLowerCase().replace(/^@/, "");
  const matches = online.filter(f => [f.name, f.username, f.id].some(value => value.toLowerCase().includes(term)));

  async function open(id: string) {
    setOpening(id);
    setChatError("");
    try {
      await openFanChat(modelId, id);
    } catch (err) {
      setChatError(errorMessage(err));
    } finally {
      setOpening("");
    }
  }

  function row(fan: OnlineFan) {
    // OnlyFans can put a parenthesized display name before the actual handle.
    const handle = /^[a-z0-9._-]+$/i.test(fan.username) ? "@" + fan.username : "";
    const label = fan.name || handle || "Fan #" + fan.id;
    const letters = Array.from(label.replace(/[^\p{L}\p{N}]/gu, "")).slice(0, 2).join("");
    return (
      <button key={fan.id} type="button" disabled={!!opening} onClick={() => void open(fan.id)}
        aria-label={`Abrir chat con ${label}`} aria-current={selectedId === fan.id || undefined}
        className="cf-row flex w-full items-center gap-2.5 px-3 py-2.5 text-left aria-[current=true]:bg-[var(--bg-surface-subtle)]">
        <span className="relative grid size-8 shrink-0 place-items-center rounded-full bg-[var(--bg-sidebar)] text-xs font-semibold">
          {letters.toUpperCase() || "•"}
          {fan.online && <span className="absolute right-0 bottom-0 size-2.5 rounded-full border-2 border-[var(--bg-surface)] bg-[var(--status-success)]" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{label}</span>
          <span className="block truncate text-xs text-[var(--text-secondary)]">
            {fan.name && handle ? handle : "#" + fan.id}
          </span>
        </span>
        <MessageCircle size={16} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
      </button>
    );
  }

  return (
    <section aria-label="Fans en línea" className="text-xs">
      <div className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 pb-3 pt-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Fans en línea ({online.length})</h2>
          <button className="cf-btn-ghost !h-8 !px-2" type="button" title="Actualizar" aria-label="Actualizar fans"
            disabled={scanning} onClick={() => void loadPage(0)}>
            <RefreshCw size={14} className={scanning ? "animate-spin" : ""} />
          </button>
        </div>
        <p role="status" className="mb-2 text-[var(--text-secondary)]">
          {scanning ? "Actualizando…" : error ? "Lista parcial" : !chats ? "Esperando a Mensajes…" :
            inbox ? "En los chats cargados" : "Actualizado a las " + updated}
        </p>
        <label className="relative block">
          <Search aria-hidden size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
          <input className="cf-input w-full !pl-8 !text-xs" type="search" aria-label="Buscar fan"
            placeholder="Nombre, usuario o ID" value={query} onChange={event => setQuery(event.target.value)} />
        </label>
      </div>
      {(error || chatError) && <p role="alert" className="p-3 text-[var(--status-danger)]">{error || chatError}</p>}
      {chats && !matches.length && !scanning && !error && <p className="p-3 text-[var(--text-secondary)]">
        {term ? "Sin coincidencias." : "No hay fans con conexión visible."}
      </p>}
      {matches.map(row)}
      {next !== null && (
        <button type="button" className="cf-btn-ghost my-2 w-full" disabled={scanning}
          onClick={() => void loadPage(next)}>
          {inbox ? "Cargar más chats" : "Cargar más"}
        </button>
      )}
    </section>
  );
}
