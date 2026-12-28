import { getVersion } from "@tauri-apps/api/app";
import { check, type DownloadEvent, type Update } from "@tauri-apps/plugin-updater";
import { ArrowDownToLine, CheckCircle2, FileText, RefreshCw, Sparkles, X } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { errorMessage, prepareForUpdate } from "./api";

const INITIAL_CHECK_DELAY_MS = 3_000;
const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const FOCUS_MIN_GAP_MS = 5 * 60 * 1000;
const MANDATORY_TAG_RE = /\[(?:OBLIGATORIO|MANDATORY)\]/i;
const MANDATORY_CLEAN_RE = /\s*\[(?:OBLIGATORIO|MANDATORY)\]\s*/gi;

export type AvailableUpdateInfo = {
  version: string;
  currentVersion: string;
  notes: string;
  isMandatory: boolean;
  date?: string;
};

type UpdaterContextValue = {
  currentVersion: string;
  availableUpdate: AvailableUpdateInfo | null;
  dismissedVersion: string | null;
  checking: boolean;
  installing: boolean;
  downloadedBytes: number;
  totalBytes: number | null;
  statusMessage: string | null;
  error: string | null;
  checkForUpdates: (manual?: boolean) => Promise<void>;
  installUpdate: () => Promise<void>;
  dismissBanner: () => void;
};

const UpdaterContext = createContext<UpdaterContextValue | null>(null);

function isMainTauriWindow(): boolean {
  return (
    typeof window !== "undefined" &&
    !window.__CF_VIEW__ &&
    "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>)
  );
}

function parseReleaseNotes(raw?: string | null): { isMandatory: boolean; notes: string } {
  const text = (raw ?? "").trim();
  if (!text) {
    return { isMandatory: false, notes: "" };
  }
  const isMandatory = MANDATORY_TAG_RE.test(text);
  const notes = text.replace(MANDATORY_CLEAN_RE, " ").replace(/^[—\-:·\s]+/, "").trim();
  return { isMandatory, notes };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AppUpdaterProvider({ children }: { children: ReactNode }) {
  const [currentVersion, setCurrentVersion] = useState("");
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdateInfo | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [downloadedBytes, setDownloadedBytes] = useState(0);
  const [totalBytes, setTotalBytes] = useState<number | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const updateRef = useRef<Update | null>(null);
  const checkingRef = useRef(false);
  const installingRef = useRef(false);
  const lastCheckAtRef = useRef(0);
  const statusTimerRef = useRef<number | null>(null);

  const flashStatus = useCallback((message: string) => {
    setStatusMessage(message);
    if (statusTimerRef.current != null) {
      window.clearTimeout(statusTimerRef.current);
    }
    statusTimerRef.current = window.setTimeout(() => {
      setStatusMessage(null);
      statusTimerRef.current = null;
    }, 5_000);
  }, []);

  const checkForUpdates = useCallback(
    async (manual = false) => {
      if (!isMainTauriWindow()) return;
      if (checkingRef.current || installingRef.current) return;

      checkingRef.current = true;
      setChecking(true);
      if (manual) {
        setError(null);
        setStatusMessage(null);
      }

      try {
        lastCheckAtRef.current = Date.now();
        const found = await check();
        if (found) {
          const prev = updateRef.current;
          if (prev && prev !== found) {
            void prev.close().catch(() => undefined);
          }
          updateRef.current = found;
          const { isMandatory, notes } = parseReleaseNotes(found.body);
          setCurrentVersion((curr) => curr || found.currentVersion);
          setAvailableUpdate({
            version: found.version,
            currentVersion: found.currentVersion,
            notes,
            isMandatory,
            date: found.date,
          });
          if (manual) {
            setDismissedVersion(null);
          }
        } else {
          const prev = updateRef.current;
          if (prev) {
            void prev.close().catch(() => undefined);
            updateRef.current = null;
          }
          setAvailableUpdate(null);
          if (manual) {
            const ver = currentVersion || (await getVersion().catch(() => ""));
            flashStatus(ver ? `Al día · v${ver}` : "Al día");
          }
        }
      } catch (caught) {
        if (manual) {
          const raw = errorMessage(caught);
          if (/release|404|not found|json/i.test(raw)) {
            const ver = currentVersion || (await getVersion().catch(() => ""));
            flashStatus(ver ? `Al día · v${ver}` : "Al día");
          } else {
            setError(`No se pudo comprobar actualizaciones: ${raw}`);
          }
        }
      } finally {
        checkingRef.current = false;
        setChecking(false);
      }
    },
    [currentVersion, flashStatus],
  );

  const installUpdate = useCallback(async () => {
    const target = updateRef.current;
    if (!target || installingRef.current) return;

    installingRef.current = true;
    setInstalling(true);
    setError(null);
    setDownloadedBytes(0);
    setTotalBytes(null);

    try {
      let accumulated = 0;
      await target.download((event: DownloadEvent) => {
        if (event.event === "Started") {
          setTotalBytes(event.data.contentLength ?? null);
        } else if (event.event === "Progress") {
          accumulated += event.data.chunkLength;
          setDownloadedBytes(accumulated);
        } else if (event.event === "Finished") {
          setTotalBytes((prev) => prev ?? accumulated);
        }
      });

      await prepareForUpdate().catch(() => undefined);
      await target.install();
    } catch (caught) {
      setError(`Error al instalar la actualización: ${errorMessage(caught)}`);
      installingRef.current = false;
      setInstalling(false);
    }
  }, []);

  const dismissBanner = useCallback(() => {
    if (availableUpdate && !availableUpdate.isMandatory && !installingRef.current) {
      setDismissedVersion(availableUpdate.version);
      setError(null);
    }
  }, [availableUpdate]);

  useEffect(() => {
    if (!isMainTauriWindow()) return;

    let alive = true;
    void getVersion()
      .then((ver) => {
        if (alive && ver) setCurrentVersion(ver);
      })
      .catch(() => undefined);

    const startupTimer = window.setTimeout(() => {
      if (alive) void checkForUpdates(false);
    }, INITIAL_CHECK_DELAY_MS);

    const pollTimer = window.setInterval(() => {
      if (alive) void checkForUpdates(false);
    }, CHECK_INTERVAL_MS);

    const onFocus = () => {
      if (!alive) return;
      if (Date.now() - lastCheckAtRef.current >= FOCUS_MIN_GAP_MS) {
        void checkForUpdates(false);
      }
    };
    window.addEventListener("focus", onFocus);

    return () => {
      alive = false;
      window.clearTimeout(startupTimer);
      window.clearInterval(pollTimer);
      window.removeEventListener("focus", onFocus);
      if (statusTimerRef.current != null) {
        window.clearTimeout(statusTimerRef.current);
      }
    };
  }, [checkForUpdates]);

  const value = useMemo<UpdaterContextValue>(
    () => ({
      currentVersion,
      availableUpdate,
      dismissedVersion,
      checking,
      installing,
      downloadedBytes,
      totalBytes,
      statusMessage,
      error,
      checkForUpdates,
      installUpdate,
      dismissBanner,
    }),
    [
      currentVersion,
      availableUpdate,
      dismissedVersion,
      checking,
      installing,
      downloadedBytes,
      totalBytes,
      statusMessage,
      error,
      checkForUpdates,
      installUpdate,
      dismissBanner,
    ],
  );

  return <UpdaterContext.Provider value={value}>{children}</UpdaterContext.Provider>;
}

export function useAppUpdater(): UpdaterContextValue | null {
  return useContext(UpdaterContext);
}

function progressPercent(downloaded: number, total: number | null): number | null {
  if (!total || total <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((downloaded / total) * 100)));
}

export function UpdateBanner() {
  const updater = useAppUpdater();
  if (!updater) return null;

  const {
    availableUpdate,
    dismissedVersion,
    installing,
    downloadedBytes,
    totalBytes,
    error,
    installUpdate,
    dismissBanner,
  } = updater;

  if (!availableUpdate || availableUpdate.isMandatory) {
    if (!error) return null;
    return (
      <div
        role="alert"
        className="flex items-center justify-between gap-3 px-5 py-2.5 text-xs"
        style={{
          background: "var(--danger-bg)",
          borderBottom: "1px solid var(--danger-border)",
          color: "var(--danger)",
        }}
      >
        <span>{error}</span>
      </div>
    );
  }

  if (dismissedVersion === availableUpdate.version && !installing) {
    return null;
  }

  const pct = progressPercent(downloadedBytes, totalBytes);

  return (
    <div
      role="region"
      aria-label="Actualización disponible"
      className="sticky top-0 z-20 shrink-0 px-5 py-3"
      style={{
        background: "var(--bg-elevated)",
        borderBottom: "1px solid var(--border)",
        boxShadow: "var(--shadow-sm)",
      }}
    >
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
            style={{ background: "var(--brand-600)", color: "var(--on-brand)" }}
          >
            <Sparkles size={16} strokeWidth={2} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                Nueva actualización disponible · v{availableUpdate.version}
              </span>
              {availableUpdate.currentVersion ? (
                <span
                  className="rounded-md px-2 py-0.5 text-[11px] font-medium tabular-nums"
                  style={{ background: "var(--bg-muted)", color: "var(--brand-700)" }}
                >
                  Actual v{availableUpdate.currentVersion}
                </span>
              ) : null}
            </div>
            {availableUpdate.notes ? (
              <p className="mt-0.5 truncate text-xs" style={{ color: "var(--text-secondary)" }}>
                {availableUpdate.notes}
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="mt-1 text-xs" style={{ color: "var(--danger)" }}>
                {error}
              </p>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {installing ? (
            <div className="flex items-center gap-3">
              <div className="flex flex-col items-end gap-1">
                <span className="text-xs font-medium tabular-nums" style={{ color: "var(--text-primary)" }}>
                  {pct != null
                    ? `Descargando ${pct}% (${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes ?? 0)})`
                    : `Descargando ${formatBytes(downloadedBytes)}…`}
                </span>
                <div
                  className="h-1.5 w-44 overflow-hidden rounded-full"
                  style={{ background: "var(--border)" }}
                >
                  <div
                    className="h-full transition-all duration-150"
                    style={{
                      width: `${pct ?? 100}%`,
                      background: "var(--brand-600)",
                    }}
                  />
                </div>
              </div>
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={() => void installUpdate()}
                className="cf-btn-primary inline-flex items-center gap-1.5 text-xs"
              >
                <ArrowDownToLine size={14} strokeWidth={2} />
                {error ? "Reintentar actualización" : "Actualizar ahora"}
              </button>
              <button
                type="button"
                onClick={dismissBanner}
                aria-label="Más tarde"
                title="Más tarde"
                className="cf-btn-secondary inline-flex items-center gap-1 text-xs"
              >
                <span>Más tarde</span>
                <X size={13} />
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function MandatoryUpdateModal() {
  const updater = useAppUpdater();
  if (!updater?.availableUpdate?.isMandatory) return null;

  const { availableUpdate, installing, downloadedBytes, totalBytes, error, installUpdate } = updater;
  const pct = progressPercent(downloadedBytes, totalBytes);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="cf-mandatory-update-title"
      className="fixed inset-0 z-50 flex items-center justify-center px-6"
      style={{
        background: "rgba(20, 20, 19, 0.6)",
        backdropFilter: "blur(3px)",
      }}
    >
      <div className="cf-card w-full max-w-md" style={{ padding: "1.75rem", boxShadow: "var(--shadow-lg)" }}>
        <div className="flex items-center gap-3">
          <span
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
            style={{ background: "var(--brand-600)", color: "var(--on-brand)" }}
          >
            <ArrowDownToLine size={20} strokeWidth={2} />
          </span>
          <div>
            <span
              className="inline-block rounded-md px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide"
              style={{ background: "var(--bg-pill)", color: "var(--text-primary)" }}
            >
              Actualización obligatoria
            </span>
            <h2
              id="cf-mandatory-update-title"
              className="mt-1 text-lg font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              CreatorFloww v{availableUpdate.version}
            </h2>
          </div>
        </div>

        <p className="mt-3 text-sm leading-relaxed" style={{ color: "var(--text-secondary)" }}>
          Hay una nueva versión crítica necesaria para continuar usando CreatorFloww con normalidad. Al pulsar actualizar, se descargará e instalará automáticamente.
        </p>

        {availableUpdate.notes ? (
          <div
            className="mt-4 max-h-40 overflow-y-auto rounded-lg px-3.5 py-2.5 text-xs whitespace-pre-line"
            style={{
              background: "var(--bg-subtle)",
              border: "1px solid var(--border)",
              color: "var(--text-primary)",
            }}
          >
            {availableUpdate.notes}
          </div>
        ) : null}

        {installing ? (
          <div className="mt-5 flex flex-col gap-2">
            <div className="flex items-center justify-between text-xs font-medium tabular-nums">
              <span style={{ color: "var(--text-primary)" }}>
                {pct != null && pct >= 100 ? "Instalando y reiniciando…" : "Descargando actualización…"}
              </span>
              <span style={{ color: "var(--text-secondary)" }}>
                {pct != null
                  ? `${pct}% · ${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes ?? 0)}`
                  : formatBytes(downloadedBytes)}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full" style={{ background: "var(--border)" }}>
              <div
                className="h-full transition-all duration-150"
                style={{
                  width: `${pct ?? 100}%`,
                  background: "var(--brand-600)",
                }}
              />
            </div>
          </div>
        ) : null}

        {error ? (
          <p role="alert" className="mt-4 text-xs" style={{ color: "var(--danger)" }}>
            {error}
          </p>
        ) : null}

        <button
          type="button"
          disabled={installing}
          onClick={() => void installUpdate()}
          className="cf-btn-primary mt-6 flex w-full items-center justify-center gap-2"
        >
          {installing ? (
            <>
              <RefreshCw size={15} className="animate-spin" />
              <span>Actualizando…</span>
            </>
          ) : (
            <>
              <ArrowDownToLine size={15} strokeWidth={2} />
              <span>{error ? "Reintentar actualización" : "Actualizar y reiniciar"}</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
}

export function SidebarUpdateControl({ navOpen }: { navOpen: boolean }) {
  const updater = useAppUpdater();
  if (!updater) return null;

  const {
    currentVersion,
    availableUpdate,
    checking,
    installing,
    downloadedBytes,
    totalBytes,
    statusMessage,
    checkForUpdates,
    installUpdate,
  } = updater;

  const pct = progressPercent(downloadedBytes, totalBytes);

  if (availableUpdate) {
    const label = installing
      ? pct != null
        ? `Actualizando (${pct}%)…`
        : "Actualizando…"
      : `Actualizar a v${availableUpdate.version}`;

    return (
      <button
        type="button"
        disabled={installing}
        onClick={() => void installUpdate()}
        title={label}
        aria-label={label}
        className={`relative flex items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-semibold transition-colors ${navOpen ? "w-full" : "h-8 w-8 justify-center px-0"}`}
        style={{
          background: "var(--brand-600)",
          color: "var(--on-brand)",
        }}
      >
        {installing ? (
          <RefreshCw size={14} className="shrink-0 animate-spin" />
        ) : (
          <ArrowDownToLine size={14} className="shrink-0" strokeWidth={2.2} />
        )}
        {navOpen ? <span className="truncate">{label}</span> : null}
        {!navOpen && !installing ? (
          <span
            className="pointer-events-none absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full"
            style={{ background: "var(--live)" }}
          />
        ) : null}
      </button>
    );
  }

  const idleLabel = checking
    ? "Buscando updates…"
    : statusMessage
      ? statusMessage
      : `${currentVersion ? `v${currentVersion} · ` : ""}Buscar updates`;

  return (
    <button
      type="button"
      disabled={checking}
      onClick={() => void checkForUpdates(true)}
      title={idleLabel}
      aria-label="Buscar actualizaciones"
      className={`flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${navOpen ? "w-full" : "h-8 w-8 justify-center px-0"}`}
      style={{ color: statusMessage ? "var(--text-primary)" : "var(--nav-muted)" }}
      onMouseEnter={(e) => {
        (e.currentTarget as HTMLButtonElement).style.background = "var(--nav-hover)";
        (e.currentTarget as HTMLButtonElement).style.color = "var(--text-primary)";
      }}
      onMouseLeave={(e) => {
        (e.currentTarget as HTMLButtonElement).style.background = "transparent";
        (e.currentTarget as HTMLButtonElement).style.color = statusMessage ? "var(--text-primary)" : "var(--nav-muted)";
      }}
    >
      {statusMessage && !checking ? (
        <CheckCircle2 size={14} className="shrink-0" style={{ color: "var(--success)" }} />
      ) : (
        <RefreshCw size={14} className={`shrink-0 ${checking ? "animate-spin" : ""}`} />
      )}
      {navOpen ? <span className="truncate tabular-nums">{idleLabel}</span> : null}
    </button>
  );
}

const WHATS_NEW_STORAGE_KEY = "cf-last-seen-whats-new";

type ReleaseHighlight = {
  title: string;
  description: string;
};

type VersionChangelog = {
  headline: string;
  subtitle: string;
  items: ReleaseHighlight[];
};

const CHANGELOG_BY_VERSION: Record<string, VersionChangelog> = {
  "0.9.2": {
    headline: "Fans en línea en Mensajes",
    subtitle: "La lista se actualiza con la actividad del chat y carga más resultados cuando los pides.",
    items: [
      { title: "Carga inicial", description: "Al abrir En línea se consulta una sola página. Si la consulta de suscriptores no está disponible, verás los fans en línea de los chats cargados." },
      { title: "Cargar más", description: "Pulsa Cargar más o Cargar más chats para ampliar la lista. El botón Actualizar vuelve a consultar el estado de los fans." },
      { title: "Estado de conexión", description: "El panel aprovecha los cambios de conexión que recibe Mensajes y evita recorrer toda la cuenta cada minuto." },
    ],
  },
  "0.9.1": {
    headline: "Mejoras en Fans en línea",
    subtitle: "Corregimos un problema que podía cerrar la sesión de OnlyFans en algunas cuentas.",
    items: [
      { title: "Actualización manual y automática", description: "Ambas consultas usan la sesión del chat abierto." },
      { title: "Una consulta por cuenta", description: "Si la lista ya se está actualizando, la aplicación evita iniciar otra consulta al mismo tiempo." },
      { title: "Cambio de cuenta", description: "Si cambias de cuenta durante la carga, la aplicación descarta los resultados pendientes de la anterior." },
    ],
  },
  "0.8.0": {
    headline: "Novedades en CreatorFloww v0.8.0",
    subtitle: "Autoría, tiempos de respuesta y asignaciones por turno.",
    items: [
      { title: "Autoría de mensajes y publicaciones", description: "Los envíos nuevos con autor confirmado muestran el usuario del equipo." },
      { title: "Tiempo promedio de respuesta (ART)", description: "Los administradores pueden consultar el ART por chatter y revisar las conversaciones pendientes en el panel." },
      { title: "Asignaciones por horario", description: "Dos empleados del mismo rol pueden compartir una modelo cuando sus turnos no se solapan." },
    ],
  },
  "0.7.3": {
    headline: "Novedades en CreatorFloww v0.7.3",
    subtitle: "Consulta los horarios y las modelos asignadas desde la lista de Equipos y Roles.",
    items: [
      {
        title: "Horarios semanales obligatorios",
        description: "Para agregar o editar un Chatter o Dropper, selecciona al menos un turno en la cuadrícula semanal.",
      },
      {
        title: "Vista de equipo más compacta",
        description: "Los días con el mismo turno aparecen agrupados. Busca por empleado o modelo y filtra por rol o estado.",
      },
    ],
  },
  "0.7.1": {
    headline: "Novedades en CreatorFloww v0.7.1",
    subtitle: "Los mensajes que envías ya no avisan, y puedes silenciar todas las notificaciones desde la campana.",
    items: [
      {
        title: "Sin avisos de tus propios mensajes",
        description:
          "El eco de OnlyFans al enviar un mensaje ya no se muestra como si el fan te hubiera escrito.",
      },
      {
        title: "Silenciar notificaciones",
        description:
          "La campana del centro de notificaciones corta los avisos de Windows y el sonido. La lista sigue guardando los eventos para revisarlos después.",
      },
    ],
  },
  "0.6.8": {
    headline: "Novedades en CreatorFloww v0.6.8",
    subtitle: "Corrección crítica en el conteo de suscripciones de Droppers y ventas instantáneas de Chatters durante sus turnos.",
    items: [
      {
        title: "Conteo de suscripciones de Droppers restaurado",
        description:
          "Se reactivó la captura y polling de notificaciones de suscripción (type=subscribed) para registrar al instante cada nuevo fan que llega durante el turno del dropper.",
      },
      {
        title: "Registro instantáneo de ventas y refresco en vivo",
        description:
          "Las propinas y compras PPV capturadas por las notificaciones en tiempo real vuelven a registrarse al instante en los turnos de chatters y actualizan en vivo el Dashboard y Reportes.",
      },
    ],
  },
  "0.6.7": {
    headline: "Novedades en CreatorFloww v0.6.7",
    subtitle: "Notificaciones pulidas: cero avisos de tus propios mensajes y contadores que se limpian automáticamente al abrir o responder cada chat.",
    items: [
      {
        title: "Cero notificaciones de tus propios mensajes",
        description:
          "Doble validación (en el WebView con el ID de la modelo desde el inicio y en Rust contra la cuenta en memoria) para que los mensajes que envías jamás disparen notificaciones.",
      },
      {
        title: "Contadores automáticos al abrir o responder chats",
        description:
          "Al abrir un chat en OnlyFans, volver a una pestaña con un chat abierto o responderle a un fan, el contador rojo del avatar y de la campana se descuenta automáticamente en Mensajes y Dashboard.",
      },
    ],
  },
  "0.6.6": {
    headline: "Novedades en CreatorFloww v0.6.6",
    subtitle: "Notificaciones nativas en tiempo real corregidas y activas tanto en el Dashboard como dentro de Mensajes.",
    items: [
      {
        title: "Entrega inmediata por WebSocket + Polling corregido",
        description:
          "Los mensajes nuevos, propinas y compras PPV recibidos por WebSocket disparan la notificación nativa y aparecen en la app al instante, sin bloqueos previos al primer polling.",
      },
      {
        title: "Centro de notificaciones en Dashboard y Mensajes",
        description:
          "Abre la campana desde la barra lateral o desde la ventana de Mensajes con contadores por modelo, filtros por tipo, salto directo al chat y silenciado local por fan.",
      },
      {
        title: "Cierre limpio y diagnóstico integrado",
        description:
          "Cierre completo de procesos secundarios al salir de la app y exportación de notifications.log en un clic desde el centro de notificaciones.",
      },
    ],
  },
  "0.6.5": {
    headline: "Novedades en CreatorFloww v0.6.5",
    subtitle: "Nuevo sistema de notificaciones nativas en tiempo real, disponible tanto en el Dashboard como dentro de Mensajes.",
    items: [
      {
        title: "Notificaciones nativas instantáneas (WebSocket + Polling local)",
        description:
          "Motor 100% local en Rust que detecta mensajes nuevos, propinas y compras PPV al instante, incluso en cuentas en segundo plano o pestañas inactivas.",
      },
      {
        title: "Centro de notificaciones en Dashboard y en Mensajes",
        description:
          "Abre la campana desde la barra principal o directamente en la ventana de Mensajes, con contadores por modelo, filtros por tipo y salto directo al chat.",
      },
      {
        title: "Silenciar fans por modelo y sonido opcional en la app",
        description:
          "Silencia fans individuales al instante sin llamadas externas y activa o desactiva el aviso sonoro desde el centro de notificaciones.",
      },
      {
        title: "Diagnóstico y exportación de logs",
        description:
          "Consulta, copia o descarga las últimas líneas de notifications.log directamente desde el pie del centro de notificaciones para soporte rápido.",
      },
    ],
  },
  "0.5.2": {
    headline: "Novedades en CreatorFloww v0.5.2",
    subtitle: "Llegaron los Scripts / Plantillas sincronizados en tiempo real para todo el equipo.",
    items: [
      {
        title: "Botón ⚡ Plantillas dentro del chat",
        description:
          "Ahora tienes el botón Plantillas junto al cuadro de mensaje en OnlyFans para elegir scripts por carpeta, insertarlos para editar (+ Insertar) o mandarlos al instante (Enviar ➤).",
      },
      {
        title: "Atajos rápidos con teclado",
        description:
          "Pulsa Tab en cualquier chat para abrir o cerrar las plantillas al instante, escribe / en el cuadro vacío para buscar, y Esc para cerrar.",
      },
      {
        title: "Sincronizado entre todos los chatters",
        description:
          "Tanto Chatters como Admins/Owners pueden crear carpetas (globales o por modelo) y scripts. Todo script que cree un chatter queda disponible al momento para que los demás también lo usen.",
      },
      {
        title: "Filtro Ocultar enviados por fan",
        description:
          "Marca los scripts enviados a cada fan con ✓ Enviado y activa Ocultar enviados para no repetir mensajes.",
      },
      {
        title: "Gestor completo en Messages → Scripts / Plantillas",
        description:
          "Organiza tus carpetas, busca mensajes y edita scripts cómodamente desde la sección Messages del CRM.",
      },
    ],
  },
};

export function WhatsNewModal() {
  const updater = useAppUpdater();
  const [openVersion, setOpenVersion] = useState<string | null>(null);

  const currentVersion = updater?.currentVersion ?? "";
  const mandatoryOpen = Boolean(updater?.availableUpdate?.isMandatory);

  useEffect(() => {
    if (!currentVersion || mandatoryOpen) return;
    if (!CHANGELOG_BY_VERSION[currentVersion]) return;
    try {
      const seen = localStorage.getItem(WHATS_NEW_STORAGE_KEY);
      if (seen !== currentVersion) {
        setOpenVersion(currentVersion);
      }
    } catch {
      setOpenVersion(currentVersion);
    }
  }, [currentVersion, mandatoryOpen]);

  if (!openVersion || mandatoryOpen) return null;
  const entry = CHANGELOG_BY_VERSION[openVersion];
  if (!entry) return null;

  const dismiss = () => {
    try {
      localStorage.setItem(WHATS_NEW_STORAGE_KEY, openVersion);
    } catch {
      // Ignore storage errors.
    }
    setOpenVersion(null);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="cf-whats-new-title"
      className="fixed inset-0 z-[95] flex items-center justify-center p-4"
      style={{
        background: "rgba(15, 23, 42, 0.72)",
        backdropFilter: "blur(6px)",
      }}
      onClick={dismiss}
    >
      <div
        className="cf-card flex max-h-[88vh] w-full max-w-lg flex-col overflow-hidden p-6"
        style={{ background: "var(--bg-elevated)", boxShadow: "var(--shadow-lg)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl"
              style={{
                background: "var(--brand-50)",
                color: "var(--brand-600)",
              }}
            >
              <Sparkles size={20} strokeWidth={2} />
            </div>
            <div className="min-w-0">
              <span
                className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide"
                style={{
                  background: "var(--brand-50)",
                  color: "var(--brand-700)",
                }}
              >
                Actualización instalada · v{openVersion}
              </span>
              <h2
                id="cf-whats-new-title"
                className="mt-1 text-lg font-semibold tracking-tight"
                style={{ color: "var(--text-primary)" }}
              >
                {entry.headline}
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={dismiss}
            aria-label="Cerrar novedades"
            className="rounded-lg p-1.5 transition-colors hover:bg-black/10"
            style={{ color: "var(--text-tertiary)" }}
          >
            <X size={18} />
          </button>
        </div>

        <p className="mt-3 text-sm leading-relaxed" style={{ color: "var(--text-secondary)" }}>
          {entry.subtitle}
        </p>

        <ul className="mt-4 flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto pr-1">
          {entry.items.map((item) => (
            <li
              key={item.title}
              className="flex items-start gap-3 rounded-xl p-3"
              style={{
                background: "var(--bg-subtle)",
                border: "1px solid var(--border)",
              }}
            >
              <span
                className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg"
                style={{
                  background: "var(--brand-50)",
                  color: "var(--brand-600)",
                }}
              >
                <FileText size={13} strokeWidth={2.2} />
              </span>
              <div className="min-w-0">
                <p className="text-xs font-semibold" style={{ color: "var(--text-primary)" }}>
                  {item.title}
                </p>
                <p className="mt-0.5 text-xs leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                  {item.description}
                </p>
              </div>
            </li>
          ))}
        </ul>

        <button
          type="button"
          onClick={dismiss}
          className="cf-btn-primary mt-5 flex w-full items-center justify-center gap-2 py-2.5 text-sm font-semibold"
        >
          <CheckCircle2 size={16} strokeWidth={2.2} />
          <span>¡Entendido, vamos allá!</span>
        </button>
      </div>
    </div>
  );
}
