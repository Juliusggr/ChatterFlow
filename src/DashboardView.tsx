import { listen } from "@tauri-apps/api/event";
import {
  ArrowRight,
  CalendarDays,
  CircleDollarSign,
  HandCoins,
  Image as ImageIcon,
  MessageCircle,
  Trash2,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  errorMessage,
  type EarningsBasis,
  type TimeRange,
} from "./api";
import {
  dashboardWindow,
  deleteShift,
  getFanCounts,
  invalidateDashboardCache,
  loadDashboardRevenue,
  loadDashboardShifts,
  subscribeActiveShifts,
  type EmployeeSaleTotal,
} from "./agency";
import { Card, SegmentedTabs } from "./components/ui";
import { loadChatterRankings } from "./reports/data";
import { useReportQuery } from "./reports/useReportQuery";
import { useReportTimeZone, useShiftChanged } from "./reports/useReportTimeZone";
import { formatCheckout, formatMoney, formatShiftDate, formatShiftTime } from "./types";

const RANGES: { id: TimeRange; label: string }[] = [
  { id: "yesterday", label: "Ayer" },
  { id: "today", label: "Hoy" },
  { id: "thisWeek", label: "Esta semana" },
  { id: "thisMonth", label: "Este mes" },
];

const BASIS_OPTIONS: { id: EarningsBasis; label: string }[] = [
  { id: "gross", label: "Bruto" },
  { id: "net", label: "Neto" },
];

const CHANNEL_CARDS: { field: "subs" | "ppv" | "tips" | "posts"; label: string; icon: LucideIcon }[] = [
  { field: "subs", label: "Suscripciones", icon: Users },
  { field: "ppv", label: "Mensajes", icon: MessageCircle },
  { field: "tips", label: "Tips", icon: HandCoins },
  { field: "posts", label: "Posts", icon: ImageIcon },
];

export function DashboardView({
  canDeleteShifts = false,
  onOpenAnalytics,
}: {
  canDeleteShifts?: boolean;
  onOpenAnalytics?: () => void;
}) {
  const [range, setRange] = useState<TimeRange>("today");
  const [timeZone] = useReportTimeZone();
  const [basis, setBasis] = useState<EarningsBasis>("gross");
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [subsMode, setSubsMode] = useState<"income" | "fans">("income");

  const period = `${range}:${timeZone}`;
  const income = useReportQuery(period, () => loadDashboardRevenue(range, timeZone), refresh);
  const team = useReportQuery(period, () => loadDashboardShifts(range, timeZone), refresh);
  const ranking = useReportQuery(period, () => loadChatterRankings(dashboardWindow(range, timeZone), timeZone), refresh);
  const fanCounts = useReportQuery("fans", getFanCounts, refresh);
  const revenue = income.data?.revenue;
  const channels = income.data?.channels[basis] ?? [];
  const shifts = team.data?.shifts ?? [];
  const clockedIn = team.data?.clockedIn ?? [];
  const sales = ranking.data?.[basis] ?? [];
  const fans = fanCounts.data;
  const error = deleteError ?? income.error ?? team.error ?? ranking.error;

  useShiftChanged(useCallback(() => {
    invalidateDashboardCache();
    setRefresh((current) => current + 1);
  }, []));

  useEffect(() => {
    let alive = true;
    let stopModels = () => {};
    let stopNotifs = () => {};
    let stopDropper = () => {};
    let timer: number | undefined;
    const scheduleRefresh = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!alive) return;
        invalidateDashboardCache();
        setRefresh((current) => current + 1);
      }, 4_000);
    };
    void listen("models-changed", scheduleRefresh).then((unlisten) => {
      if (alive) stopModels = unlisten;
      else unlisten();
    });
    void listen<{ eventType?: string }>("cf-notification", (event) => {
      const eventType = event.payload?.eventType;
      if (eventType === "purchase" || eventType === "tip") {
        scheduleRefresh();
      }
    }).then((unlisten) => {
      if (alive) stopNotifs = unlisten;
      else unlisten();
    });
    void listen("dropper-activity-changed", scheduleRefresh).then((unlisten) => {
      if (alive) stopDropper = unlisten;
      else unlisten();
    });
    const stopShifts = subscribeActiveShifts(scheduleRefresh);
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
      stopModels();
      stopNotifs();
      stopDropper();
      stopShifts();
    };
  }, []);

  async function removeShift(id: string) {
    setDeleteError(null);
    setDeletingId(id);
    try {
      await deleteShift(id);
      invalidateDashboardCache();
      setPendingDeleteId(null);
      setRefresh((current) => current + 1);
    } catch (caught) {
      setDeleteError(errorMessage(caught));
    } finally {
      setDeletingId(null);
    }
  }

  const rangeLabel = RANGES.find((item) => item.id === range)?.label ?? "";
  const topSales = sales.slice(0, 3);

  return (
    <section className="flex flex-col gap-5">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight" style={{ color: "var(--text-primary)" }}>
          Dashboard
        </h1>

        <div className="flex flex-wrap items-center gap-3">
          <SegmentedTabs label="Earnings basis" value={basis} options={BASIS_OPTIONS} onChange={setBasis} />
          <SegmentedTabs label="Time range" value={range} options={RANGES} onChange={setRange} />
        </div>
      </header>

      {error ? (
        <p role="alert" className="text-sm" style={{ color: "var(--status-danger)" }}>
          {error}
        </p>
      ) : null}

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1.85fr)_minmax(17rem,1fr)]">
        <div className="flex min-w-0 flex-col gap-4">
          <Card as="article" className="min-w-0 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
                  Ingresos
                </h2>
                <span
                  className="rounded-lg px-2.5 py-1 text-xs font-medium"
                  style={{ background: "var(--bg-pill)", color: "var(--text-secondary)" }}
                >
                  {rangeLabel}
                </span>
              </div>
              <div className="flex items-center gap-4 text-xs" style={{ color: "var(--text-secondary)" }}>
                <span className="inline-flex items-center gap-1.5">
                  <i className="h-2.5 w-2.5 rounded-[3px]" style={{ background: "var(--accent-stone-bar)" }} />
                  Bruto
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <i className="h-2.5 w-2.5 rounded-[3px]" style={{ background: "var(--accent-charcoal)" }} />
                  Neto
                </span>
              </div>
            </div>
            <div className="mt-5 grid gap-4 sm:grid-cols-3">
              <RevenueFigure
                label="Ingreso bruto"
                value={revenue ? formatMoney(revenue.gross) : income.loading ? null : "—"}
                onOpen={onOpenAnalytics}
              />
              <RevenueFigure
                label="Ingreso neto"
                value={revenue ? formatMoney(revenue.net) : income.loading ? null : "—"}
                onOpen={onOpenAnalytics}
              />
              <RevenueFigure
                label="Promedio diario"
                value={revenue ? formatMoney(revenue.averageDaily) : income.loading ? null : "—"}
                onOpen={onOpenAnalytics}
              />
            </div>
            <div
              className={`mt-5 h-60 ${income.loading ? "cf-skeleton rounded-xl" : ""}`}
              role="img"
              aria-busy={income.loading}
              aria-label={revenue
                ? `Ingresos por día. Bruto ${formatMoney(revenue.gross)}, neto ${formatMoney(revenue.net)}.`
                : income.loading ? "Cargando ingresos" : "Ingresos no disponibles"}
            >
              {revenue && <ResponsiveContainer width="100%" height="100%">
                {/* Nested bars: the narrower Neto bar sits inside the wider Bruto bar. */}
                <BarChart
                  data={revenue.bars}
                  barGap={-20}
                  barCategoryGap="20%"
                  margin={{ top: 8, right: 4, left: 0, bottom: 0 }}
                >
                  <CartesianGrid vertical={false} stroke="var(--border-subtle)" />
                  <XAxis
                    dataKey="label"
                    axisLine={false}
                    tickLine={false}
                    tick={{ fill: "var(--text-muted)", fontSize: 11 }}
                  />
                  <YAxis
                    axisLine={false}
                    tickLine={false}
                    width={48}
                    tick={{ fill: "var(--text-muted)", fontSize: 11 }}
                    tickFormatter={(value) => axisMoney(Number(value))}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--bg-surface-subtle)" }}
                    contentStyle={{
                      backgroundColor: "var(--bg-surface)",
                      borderColor: "var(--border-subtle)",
                      borderRadius: 12,
                      color: "var(--text-primary)",
                    }}
                    formatter={(value) => formatMoney(Number(value))}
                  />
                  <Bar dataKey="gross" name="Bruto" barSize={24} fill="var(--accent-stone-bar)" radius={[6, 6, 0, 0]} isAnimationActive={false} />
                  <Bar dataKey="net" name="Neto" barSize={16} fill="var(--accent-charcoal)" radius={[5, 5, 0, 0]} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>}
            </div>
          </Card>

          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {CHANNEL_CARDS.map((card) => {
              const points = channels.map((point) => ({ label: point.label, value: point[card.field] }));
              const total = points.reduce((sum, point) => sum + (Number.isFinite(point.value) ? point.value : 0), 0);
              const Icon = card.icon;
              const showingFans = card.field === "subs" && subsMode === "fans";
              return (
                <Card as="article" key={card.field} className="flex min-w-0 flex-col">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <Icon size={15} strokeWidth={1.75} style={{ color: "var(--text-secondary)" }} aria-hidden="true" />
                      <h2 className="truncate text-sm font-medium" style={{ color: "var(--text-secondary)" }}>
                        {card.label}
                      </h2>
                    </div>
                    <OpenArrow label={card.label} onOpen={onOpenAnalytics} />
                  </div>
                  {card.field === "subs" ? (
                    <SegmentedTabs
                      className="mt-3 self-start !gap-0.5 !p-0.5 [&>button]:!px-2 [&>button]:!py-0.5 [&>button]:!text-xs"
                      label="Suscripciones o fans"
                      value={subsMode}
                      options={[
                        { id: "income", label: "Ingresos" },
                        { id: "fans", label: "Fans" },
                      ]}
                      onChange={setSubsMode}
                    />
                  ) : null}
                  <p
                    className="mt-3 text-2xl font-semibold tabular-nums tracking-[-0.025em]"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {showingFans ? (
                      fanCounts.loading ? (
                        <span className="cf-skeleton inline-block h-8 w-24 rounded-lg" />
                      ) : fans?.total == null ? (
                        "—"
                      ) : (
                        fans.total.toLocaleString("es")
                      )
                    ) : income.loading ? (
                      <span className="cf-skeleton inline-block h-8 w-24 rounded-lg" />
                    ) : (
                      income.error ? "—" : formatMoney(total)
                    )}
                  </p>
                  {showingFans ? (
                    <ul className="mt-3 flex max-h-14 flex-col gap-1 overflow-auto text-xs" aria-label="Fans por cuenta">
                      {fanCounts.loading ? null : fanCounts.error ? (
                        <li>Datos no disponibles</li>
                      ) : (fans?.accounts ?? []).length === 0 ? (
                        <li style={{ color: "var(--text-muted)" }}>Sin cuentas</li>
                      ) : (
                        fans?.accounts.map((account) => (
                          <li key={account.modelId} className="flex items-center justify-between gap-3">
                            <span className="min-w-0 truncate" style={{ color: "var(--text-secondary)" }}>
                              {account.name}
                            </span>
                            <span className="tabular-nums font-medium" style={{ color: "var(--text-primary)" }}>
                              {account.fans == null ? "—" : account.fans.toLocaleString("es")}
                            </span>
                          </li>
                        ))
                      )}
                    </ul>
                  ) : (
                    <div className="mt-3 h-14" role="img" aria-label={`${card.label} por día`}>
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={points} barCategoryGap="12%" margin={{ top: 4, right: 0, left: 0, bottom: 0 }}>
                          <Bar
                            dataKey="value"
                            fill="var(--accent-terracotta)"
                            radius={[2, 2, 0, 0]}
                            isAnimationActive={false}
                          />
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  )}
                </Card>
              );
            })}
          </div>
        </div>

        <Card as="article" className="flex min-h-72 flex-col">
          <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
            Empleados
          </h2>
          <p className="mt-1 text-xs" style={{ color: "var(--text-muted)" }}>
            {basis === "net" ? "Neto del período" : "Bruto del período"}
          </p>
          {!ranking.data ? (
            <PanelStatus loading={ranking.loading} />
          ) : sales.length === 0 ? (
            <EmptyState icon={CircleDollarSign} label="Sin ventas en este período" />
          ) : (
            <ol className="mt-4 flex flex-col gap-3">
              {topSales.map((sale, index) => (
                <EmployeeCard key={sale.employeeId} sale={sale} position={index + 1} total={sales.length} />
              ))}
            </ol>
          )}
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Panel title="Mis turnos" icon={CalendarDays}>
          {!team.data ? (
            <PanelStatus loading={team.loading} />
          ) : shifts.length === 0 ? (
            <EmptyState icon={CalendarDays} label="Sin turnos en este período" />
          ) : (
            <ul className="flex flex-col">
              {shifts.map((shift, index) => (
                <li
                  key={shift.id}
                  className="grid grid-cols-2 gap-x-4 gap-y-2 py-3 text-sm"
                  style={index > 0 ? { borderTop: "1px solid var(--border-subtle)" } : undefined}
                >
                  <ShiftField label="Usuario" value={shift.employeeName} />
                  <ShiftField label="Fecha" value={formatShiftDate(shift.startTime, timeZone)} />
                  <ShiftField label="Hora del check-in" value={formatShiftTime(shift.startTime, timeZone)} />
                  <ShiftField label="Hora del check-out" value={formatCheckout(shift.startTime, shift.endTime, timeZone)} />
                  {canDeleteShifts ? (
                    <ShiftDelete
                      pending={pendingDeleteId === shift.id}
                      busy={deletingId === shift.id}
                      onAsk={() => setPendingDeleteId(shift.id)}
                      onCancel={() => setPendingDeleteId(null)}
                      onConfirm={() => void removeShift(shift.id)}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Empleados activos" icon={Users}>
          {!team.data ? (
            <PanelStatus loading={team.loading} />
          ) : clockedIn.length === 0 ? (
            <EmptyState icon={Users} label="No hay empleados con turno activo." />
          ) : (
            <ul className="flex flex-col gap-2">
              {clockedIn.map((employee) => (
                <li key={employee.id} className="flex items-center gap-2.5 py-1.5">
                  <span
                    className="relative flex h-2 w-2 shrink-0 rounded-full"
                    aria-hidden="true"
                    style={{ background: "var(--status-success)" }}
                  >
                    <span
                      className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-75"
                      style={{ background: "var(--status-success)" }}
                    />
                  </span>
                  <span className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                    {employee.name}
                  </span>
                  <span className="cf-badge cf-badge-neutral ml-auto">
                    {employee.role}
                  </span>
                  {canDeleteShifts ? (
                    <ShiftDelete
                      inline
                      pending={pendingDeleteId === employee.id}
                      busy={deletingId === employee.id}
                      onAsk={() => setPendingDeleteId(employee.id)}
                      onCancel={() => setPendingDeleteId(null)}
                      onConfirm={() => void removeShift(employee.id)}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Ventas por empleado" icon={CircleDollarSign}>
          {!ranking.data ? (
            <PanelStatus loading={ranking.loading} />
          ) : sales.length === 0 ? (
            <EmptyState icon={CircleDollarSign} label="Sin ventas en este período" />
          ) : (
            <ul className="flex flex-col gap-1">
              {sales.map((sale, index) => (
                <li
                  key={sale.employeeId}
                  className="flex items-center justify-between gap-3 py-2 text-sm"
                  style={index < sales.length - 1 ? { borderBottom: "1px solid var(--border-subtle)" } : {}}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold"
                      style={{ background: "var(--bg-pill)", color: "var(--text-primary)" }}
                    >
                      {sale.name[0]?.toUpperCase()}
                    </span>
                    <span className="truncate font-medium" style={{ color: "var(--text-primary)" }}>
                      {sale.name}
                    </span>
                  </span>
                  <span className="shrink-0 tabular-nums font-semibold" style={{ color: "var(--text-primary)" }}>
                    {formatMoney(sale.amount)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </section>
  );
}

function PanelStatus({ loading }: { loading: boolean }) {
  return loading ? (
    <div className="cf-skeleton mt-4 h-24 rounded-xl" role="status">
      <span className="sr-only">Cargando datos</span>
    </div>
  ) : (
    <p className="mt-4 text-sm text-[var(--text-secondary)]">Datos no disponibles</p>
  );
}

function axisMoney(value: number): string {
  if (!Number.isFinite(value)) return "$0";
  if (Math.abs(value) >= 1000) {
    const thousands = value / 1000;
    return `$${thousands >= 10 ? Math.round(thousands) : thousands.toFixed(1)}K`;
  }
  return `$${Math.round(value)}`;
}

function OpenArrow({ label, onOpen }: { label: string; onOpen?: () => void }) {
  if (!onOpen) {
    return <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" style={{ color: "var(--text-muted)" }} />;
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Ver ${label} en Analytics`}
      title="Ver en Analytics"
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-pill)] hover:text-[var(--text-primary)]"
      style={{ color: "var(--text-muted)" }}
    >
      <ArrowRight size={14} strokeWidth={1.75} />
    </button>
  );
}

function RevenueFigure({ label, value, onOpen }: { label: string; value: string | null; onOpen?: () => void }) {
  return (
    <div>
      <p className="flex items-center gap-1 text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
        {label}
        <OpenArrow label={label} onOpen={onOpen} />
      </p>
      <p
        className="mt-1 text-2xl font-semibold tabular-nums tracking-[-0.025em] sm:text-3xl"
        style={{ color: "var(--text-primary)" }}
      >
        {value == null ? <span className="cf-skeleton inline-block h-8 w-28 rounded-lg" /> : value}
      </p>
    </div>
  );
}

function EmployeeCard({ sale, position, total }: { sale: EmployeeSaleTotal; position: number; total: number }) {
  const first = position === 1;
  const hasShifts = typeof sale.shifts === "number";
  const average =
    hasShifts && (sale.shifts ?? 0) > 0 ? formatMoney(sale.amount / (sale.shifts as number)) : "—";
  return (
    <li className="rounded-xl p-4" style={{ background: "var(--bg-surface-subtle)", border: "1px solid var(--border-subtle)" }}>
      <span
        className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-xs font-medium tabular-nums"
        style={
          first
            ? { background: "var(--status-success-bg)", color: "var(--status-success)" }
            : { background: "var(--bg-pill)", color: "var(--text-secondary)" }
        }
      >
        ★ #{position} de {total} en ventas
      </span>
      <p className="mt-2 truncate text-xl font-semibold tracking-tight" style={{ color: "var(--text-primary)" }} title={sale.name}>
        {sale.name}
      </p>
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
        <Stat label="Ventas" value={formatMoney(sale.amount)} strong />
        <Stat label="Turnos" value={hasShifts ? String(sale.shifts) : "—"} />
        <Stat label="Promedio / turno" value={average} />
        <Stat label="Transacciones" value={typeof sale.salesCount === "number" ? String(sale.salesCount) : "—"} />
      </dl>
    </li>
  );
}

function Stat({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium" style={{ color: "var(--text-muted)" }}>
        {label}
      </dt>
      <dd
        className={`mt-0.5 truncate text-sm tabular-nums ${strong ? "font-semibold" : "font-medium"}`}
        style={{ color: "var(--text-primary)" }}
      >
        {value}
      </dd>
    </div>
  );
}

function ShiftDelete({
  pending,
  busy,
  inline = false,
  onAsk,
  onCancel,
  onConfirm,
}: {
  pending: boolean;
  busy: boolean;
  inline?: boolean;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const compact = { height: 28, padding: "0 0.65rem", fontSize: 12 } as const;
  if (!pending) {
    return (
      <button
        type="button"
        className={`cf-btn-danger w-fit ${inline ? "" : "col-span-2"}`}
        style={compact}
        onClick={onAsk}
      >
        <Trash2 size={13} strokeWidth={2} />
        Eliminar
      </button>
    );
  }
  return (
    <span className={`flex flex-wrap gap-2 ${inline ? "" : "col-span-2"}`}>
      <button
        type="button"
        className="cf-btn-danger-confirm"
        style={compact}
        disabled={busy}
        onClick={onConfirm}
      >
        {busy ? "Eliminando…" : "Confirmar"}
      </button>
      <button type="button" className="cf-btn-secondary" style={compact} disabled={busy} onClick={onCancel}>
        Cancelar
      </button>
    </span>
  );
}

function ShiftField({ label, value }: { label: string; value: string }) {
  return (
    <span>
      <span className="block text-[11px] font-medium" style={{ color: "var(--text-muted)" }}>
        {label}
      </span>
      <span className="block font-medium tabular-nums" style={{ color: "var(--text-primary)" }}>
        {value}
      </span>
    </span>
  );
}

function Panel({
  title,
  icon: Icon,
  children,
}: {
  title: string;
  icon: LucideIcon;
  children: ReactNode;
}) {
  return (
    <Card className="flex min-h-56 flex-col">
      <div className="mb-4 flex items-center gap-2">
        <Icon size={16} strokeWidth={1.75} style={{ color: "var(--text-secondary)" }} />
        <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          {title}
        </h2>
      </div>
      <div className="flex flex-1 flex-col">{children}</div>
    </Card>
  );
}

function EmptyState({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 py-6 text-center">
      <div
        className="flex h-10 w-10 items-center justify-center rounded-full"
        style={{ background: "var(--bg-pill)" }}
      >
        <Icon size={18} strokeWidth={1.5} style={{ color: "var(--text-muted)" }} aria-hidden="true" />
      </div>
      <p className="text-sm" style={{ color: "var(--text-muted)" }}>
        {label}
      </p>
    </div>
  );
}
