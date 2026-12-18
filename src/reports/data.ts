import type { EarningsBasis } from "../api";
import {
  deleteShift,
  isManager,
  listShiftTemplates,
  loadMyProfile,
  readLocalDismissedShifts,
  type LocalDismissedShift,
} from "../agency";
import { normalizeShiftTime, shiftLabel, type ShiftRole } from "../shifts";
import { supabase } from "../supabase";
import { roundMoney } from "./format";
import { addZonedDays, DEFAULT_TIME_ZONE, zonedDate, zonedParts, type ZonedParts } from "./timeZone";

export type ReportRangeId = "today" | "yesterday" | "week" | "month" | "days90" | "year" | "all";

export const REPORT_RANGES: { id: ReportRangeId; label: string }[] = [
  { id: "today", label: "Hoy" },
  { id: "yesterday", label: "Ayer" },
  { id: "week", label: "Esta semana" },
  { id: "month", label: "Este mes" },
  { id: "days90", label: "90 días" },
  { id: "year", label: "Este año" },
  { id: "all", label: "Todo" },
];

export type ChatterModelBreakdown = {
  id: string;
  modelId: string;
  accountName: string;
  sales: number;
  salesCount: number;
};

export type ChatterSummaryRow = {
  id: string;
  name: string;
  schedule: string;
  sales: number;
  salesCount: number;
  shifts: number;
  workedMinutes: number;
  modelsCount: number;
  models: ChatterModelBreakdown[];
};

export type ChatterShiftGroup = {
  id: string;
  shiftId: string;
  chatterUserId: string;
  chatterName: string;
  shiftStart: string;
  shiftEnd: string | null;
  scheduleLabel: string;
  status: "active" | "completed";
  sales: number;
  salesCount: number;
  workedMinutes: number;
  accountsCount: number;
  models: ChatterModelBreakdown[];
};

export type ChatterRankingEntry = {
  id: string;
  name: string;
  amount: number;
  salesCount: number;
  shifts: number;
};

export type EmployeeReport = {
  labels: string[];
  series: { id: string; name: string; values: number[] }[];
  ranking: ChatterRankingEntry[];
  totalSales: number;
  totalWorkedMinutes: number;
  totalShifts: number;
  rows: ChatterSummaryRow[];
  shiftGroups: ChatterShiftGroup[];
};

export type CreatorReport = {
  total: number;
  totalChange: number | null;
  subscriptions: number;
  subscriptionsChange: number | null;
  messages: number;
  messagesChange: number | null;
  tips: number;
  tipsChange: number | null;
  trends: { label: string; amount: number }[];
  messagesAmount: number;
  otherAmount: number;
  pages: {
    id: string;
    name: string;
    avatarUrl: string | null;
    messageEarnings: number;
    totalEarnings: number;
  }[];
};

type SalePoint = {
  employeeId: string;
  name: string;
  role: string | null;
  gross: number;
  net: number;
  at: string;
  modelId?: string;
  modelName?: string;
  fanId?: string;
  category?: string;
  sourceId?: string | null;
};

type ModelSaleTxRow = {
  modelId: string;
  txId: string;
  fanId: string;
  category: "ppv" | "tip";
  gross: number;
  net: number;
  at: string;
};

type ModelEarningRow = {
  modelId: string;
  type: string;
  gross: number;
  net: number;
  at: string;
};

type Bucket = { key: string; label: string };

const REPORT_CACHE_TTL_MS = 8_000;

/**
 * Operational shift-day boundary:
 * Every shift day runs from 05:00 a. m. of day D until 05:00 a. m. of day D + 1,
 * keeping AM shifts, afternoon shifts, and overnight shifts (through 5:00 a. m. madrugada)
 * unified in the same report day.
 */
export const SHIFT_DAY_CUTOFF_HOUR = 5;

export function operationalDayParts(date: Date, timeZone: string): ZonedParts {
  const local = zonedParts(date, timeZone);
  if (local.hour < SHIFT_DAY_CUTOFF_HOUR) {
    const prev = zonedParts(addZonedDays(local, -1, timeZone), timeZone);
    return { year: prev.year, month: prev.month, day: prev.day, hour: 0, minute: 0, second: 0 };
  }
  return { year: local.year, month: local.month, day: local.day, hour: 0, minute: 0, second: 0 };
}

export function currentOperationalDateKey(timeZone: string, now = new Date()): string {
  return dayKeyFromParts(operationalDayParts(now, timeZone));
}

function shiftDayStart(parts: { year: number; month: number; day: number }, timeZone: string): Date {
  return zonedDate(parts.year, parts.month, parts.day, SHIFT_DAY_CUTOFF_HOUR, 0, 0, timeZone);
}

function addShiftDays(parts: ZonedParts, days: number, timeZone: string): Date {
  const target = zonedParts(addZonedDays(parts, days, timeZone), timeZone);
  return shiftDayStart(target, timeZone);
}

export function shiftDayWindowForDate(dateKey: string, timeZone: string): { from: string; to: string } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const parts: ZonedParts = { year, month, day, hour: 0, minute: 0, second: 0 };
  const from = shiftDayStart(parts, timeZone);
  const to = addShiftDays(parts, 1, timeZone);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return null;
  return { from: from.toISOString(), to: to.toISOString() };
}

/**
 * Hard launch cutoffs:
 * - Droppers: nothing on or before 2026-11-25 (only >= 2026-11-26 00:00:00 in the report timezone).
 * - Chatters: nothing on or before 2026-11-26 (only >= 2026-11-27 00:00:00 in the report timezone).
 */
function dropperMinDate(timeZone: string): Date {
  return zonedDate(2026, 11, 26, 0, 0, 0, timeZone);
}

function chatterMinDate(timeZone: string): Date {
  return zonedDate(2026, 11, 27, 0, 0, 0, timeZone);
}

function clampMinIso(from: string | null, minDate: Date): string {
  if (!from) return minDate.toISOString();
  const fromMs = new Date(from).getTime();
  if (!Number.isFinite(fromMs) || fromMs < minDate.getTime()) {
    return minDate.toISOString();
  }
  return from;
}

function isShiftUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim());
}

let employeeCache: {
  key: string;
  at: number;
  inputs: EmployeeReportInputs;
} | null = null;

type EmployeeReportInputs = {
  chatters: { id: string; name: string }[];
  sales: SalePoint[];
  slotsByChatter: Map<string, ScheduleSlot[]>;
  accountsByChatter: Map<string, AssignedAccount[]>;
  modelNamesById: Map<string, string>;
  shifts: DropperShiftRow[];
  shiftLogUserId: string | null;
  visibleModelIds: ReadonlySet<string> | null;
};

let creatorCache: {
  key: string;
  at: number;
  byBasis: Record<EarningsBasis, CreatorReport>;
} | null = null;

const lastSavedShiftFingerprints = new Map<string, string>();

export async function loadEmployeeReport(range: ReportRangeId, basis: EarningsBasis, timeZone: string): Promise<EmployeeReport> {
  const profile = await loadMyProfile();
  if (!profile) throw new Error("No hay una sesión activa");
  const cacheKey = `${profile.id}:${range}:${timeZone}`;
  if (employeeCache && employeeCache.key === cacheKey && Date.now() - employeeCache.at < REPORT_CACHE_TTL_MS) {
    return buildEmployeeReport({ range, basis, timeZone, ...employeeCache.inputs });
  }

  const manager = isManager(profile.role);
  // Chatters see every peer in the ranking/summary; only the shift log stays private.
  const seesAllChatters = manager || profile.role === "chatter";
  const chatters = seesAllChatters ? await listActiveChatters() : [];
  const chatterIds = chatters.map((chatter) => chatter.id);
  const shiftLogUserId = manager ? null : profile.id;

  const [recordedSales, slotsByChatter, accountsByChatter, chatterShifts, modelSaleTx, modelNamesById] = await Promise.all([
    listChatterSales(range, timeZone, seesAllChatters ? null : profile.id),
    listScheduleSlots(chatterIds, "chatter"),
    listAssignedAccounts(chatterIds),
    listChatterShifts(chatterIds, range, timeZone),
    chatterIds.length > 0 ? listModelSaleTransactions(range, timeZone) : Promise.resolve([]),
    listAccessibleModelNames(),
  ]);

  const sales = mergeAttributedModelSales({
    chatters,
    recordedSales,
    modelSaleTx,
    slotsByChatter,
    accountsByChatter,
    modelNamesById,
    shifts: chatterShifts,
    timeZone,
  });

  const inputs: EmployeeReportInputs = {
    chatters,
    sales,
    slotsByChatter,
    accountsByChatter,
    modelNamesById,
    shifts: chatterShifts,
    shiftLogUserId,
    visibleModelIds: manager ? null : new Set(modelNamesById.keys()),
  };
  employeeCache = { key: cacheKey, at: Date.now(), inputs };
  return buildEmployeeReport({ range, basis, timeZone, ...inputs });
}

export function invalidateEmployeeReportCache(): void {
  employeeCache = null;
}

export async function deleteChatterShift(group: ChatterShiftGroup): Promise<void> {
  await deleteShift(group.shiftId);
  employeeCache = null;
}

export async function loadEmployeeShiftsForDate(
  dateKey: string,
  basis: EarningsBasis,
  timeZone: string,
): Promise<ChatterShiftGroup[]> {
  const customWindow = shiftDayWindowForDate(dateKey, timeZone);
  if (!customWindow) return [];
  const profile = await loadMyProfile();
  if (!profile) throw new Error("No hay una sesión activa");
  const manager = isManager(profile.role);
  const seesAllChatters = manager || profile.role === "chatter";
  const chatters = seesAllChatters ? await listActiveChatters() : [];
  const chatterIds = chatters.map((chatter) => chatter.id);
  const shiftLogUserId = manager ? null : profile.id;

  const [recordedSales, slotsByChatter, accountsByChatter, chatterShifts, modelSaleTx, modelNamesById] =
    await Promise.all([
      listChatterSales(customWindow, timeZone, seesAllChatters ? null : profile.id),
      listScheduleSlots(chatterIds, "chatter"),
      listAssignedAccounts(chatterIds),
      listChatterShifts(chatterIds, customWindow, timeZone),
      chatterIds.length > 0 ? listModelSaleTransactions(customWindow, timeZone) : Promise.resolve([]),
      listAccessibleModelNames(),
    ]);

  const sales = mergeAttributedModelSales({
    chatters,
    recordedSales,
    modelSaleTx,
    slotsByChatter,
    accountsByChatter,
    modelNamesById,
    shifts: chatterShifts,
    timeZone,
  });

  return buildEmployeeReport({
    range: "today",
    customWindow,
    basis,
    timeZone,
    chatters,
    sales,
    slotsByChatter,
    accountsByChatter,
    modelNamesById,
    shifts: chatterShifts,
    shiftLogUserId,
    visibleModelIds: manager ? null : new Set(modelNamesById.keys()),
  }).shiftGroups;
}

/**
 * Chatter ranking for an arbitrary window (used by the Dashboard "Empleados" card).
 * Merges recorded public.sales with real model_transactions attributed through
 * assignment + schedule + check-in, so it matches Employee Reports.
 */
export type RankedEmployee = {
  employeeId: string;
  name: string;
  amount: number;
  salesCount: number;
  shifts: number;
};

export async function loadChatterRankings(
  window: { from: string; to: string },
  timeZone: string,
): Promise<{ net: RankedEmployee[]; gross: RankedEmployee[] }> {
  const profile = await loadMyProfile();
  if (!profile) return { net: [], gross: [] };
  const manager = isManager(profile.role);
  const seesAllChatters = manager || profile.role === "chatter";
  const chatters = seesAllChatters ? await listActiveChatters() : [];
  const chatterIds = chatters.map((chatter) => chatter.id);
  const [recordedSales, slotsByChatter, accountsByChatter, chatterShifts, modelSaleTx] = await Promise.all([
    listChatterSales(window, timeZone, seesAllChatters ? null : profile.id),
    listScheduleSlots(chatterIds, "chatter"),
    listAssignedAccounts(chatterIds),
    listChatterShifts(chatterIds, window, timeZone),
    chatterIds.length > 0 ? listModelSaleTransactions(window, timeZone) : Promise.resolve([]),
  ]);
  const sales = mergeAttributedModelSales({
    chatters,
    recordedSales,
    modelSaleTx,
    slotsByChatter,
    accountsByChatter,
    shifts: chatterShifts,
    timeZone,
  });
  const totals = new Map<string, { name: string; gross: number; net: number; count: number }>();
  for (const sale of sales) {
    if (sale.role !== "chatter") continue;
    const current = totals.get(sale.employeeId) ?? { name: sale.name, gross: 0, net: 0, count: 0 };
    current.count += 1;
    current.gross = roundMoney(current.gross + (Number.isFinite(sale.gross) ? sale.gross : 0));
    current.net = roundMoney(current.net + (Number.isFinite(sale.net) ? sale.net : 0));
    totals.set(sale.employeeId, current);
  }
  const rank = (pick: "gross" | "net") =>
    [...totals.entries()]
      .map(([employeeId, row]) => ({
        employeeId,
        name: row.name,
        amount: row[pick],
        salesCount: row.count,
        shifts: chatterShifts.filter((shift) => shift.userId === employeeId).length,
      }))
      .filter((row) => row.amount > 0)
      .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name, "es"));
  return { net: rank("net"), gross: rank("gross") };
}

export function buildEmployeeReport(input: {
  range: ReportRangeId;
  customWindow?: { from: string | null; to: string };
  basis: EarningsBasis;
  timeZone: string;
  chatters: { id: string; name: string }[];
  sales: SalePoint[];
  slotsByChatter?: Map<string, ScheduleSlot[]>;
  accountsByChatter?: Map<string, AssignedAccount[]>;
  modelNamesById?: Map<string, string>;
  shifts?: DropperShiftRow[];
  shiftLogUserId?: string | null;
  visibleModelIds?: ReadonlySet<string> | null;
  now?: Date;
}): EmployeeReport {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const slotsByChatter = input.slotsByChatter ?? new Map<string, ScheduleSlot[]>();
  const accountsByChatter = input.accountsByChatter ?? new Map<string, AssignedAccount[]>();
  const minChatterMs = chatterMinDate(input.timeZone).getTime();
  const { from, to } = input.customWindow ?? queryWindow(input.range, input.timeZone, now);
  const rangeStartMs = Math.max(from ? new Date(from).getTime() : minChatterMs, minChatterMs);
  const rangeEndMs = new Date(to).getTime();

  // Real check-in shifts belonging to this operational shift-day window.
  const shiftsInRange = (input.shifts ?? [])
    .map((shift) => {
      const startMs = new Date(shift.clockIn).getTime();
      const endRaw = shift.clockOut ? new Date(shift.clockOut).getTime() : nowMs;
      return { shift, startMs, endMs: Number.isFinite(endRaw) ? endRaw : nowMs };
    })
    .filter(
      ({ startMs }) =>
        Number.isFinite(startMs) &&
        startMs >= minChatterMs &&
        startMs >= rangeStartMs &&
        startMs < rangeEndMs,
    );

  const firstCheckInMs = shiftsInRange.reduce<number | null>(
    (earliest, item) => (earliest === null || item.startMs < earliest ? item.startMs : earliest),
    null,
  );

  const salesByChatter = input.sales.filter((sale) => {
    if (sale.role !== "chatter") return false;
    if (sale.category) {
      const cat = normalizeSaleCategory(sale.category);
      if (cat !== "ppv" && cat !== "tip") return false;
    }
    const ms = new Date(sale.at).getTime();
    return Number.isFinite(ms) && ms >= minChatterMs && ms >= rangeStartMs && ms < rangeEndMs;
  });
  const granularity = resolveBucketGranularity(
    input.range,
    salesByChatter.map((sale) => sale.at),
    input.timeZone,
  );
  const keys = salesByChatter
    .map((sale) => bucketKeyFor(granularity, sale.at, input.timeZone))
    .filter((key): key is string => Boolean(key));
  const buckets = collectBuckets(input.range, keys, input.timeZone, granularity, now, firstCheckInMs);

  const modelNames = new Map<string, string>(input.modelNamesById ?? []);
  for (const accounts of accountsByChatter.values()) {
    for (const account of accounts) {
      if (account.modelId && account.name && account.name !== "Cuenta") {
        modelNames.set(account.modelId, account.name);
      }
    }
  }
  for (const sale of salesByChatter) {
    if (sale.modelId && sale.modelName && sale.modelName !== "Cuenta") {
      modelNames.set(sale.modelId, sale.modelName);
    }
  }
  const modelName = (modelId: string | undefined) => (modelId ? modelNames.get(modelId) : undefined) ?? "Cuenta";

  type Agg = {
    name: string;
    total: number;
    count: number;
    byBucket: Map<string, number>;
    byModel: Map<string, { sales: number; count: number }>;
  };
  const byEmployee = new Map<string, Agg>();
  const ensure = (id: string, name: string): Agg => {
    const existing = byEmployee.get(id);
    if (existing) {
      if (name) existing.name = name;
      return existing;
    }
    const created: Agg = { name, total: 0, count: 0, byBucket: new Map(), byModel: new Map() };
    byEmployee.set(id, created);
    return created;
  };
  for (const chatter of input.chatters) ensure(chatter.id, chatter.name);

  type ShiftAgg = {
    shift: DropperShiftRow;
    startMs: number;
    endMs: number;
    windowStart: number | null;
    windowEnd: number | null;
    saleWindowEnd: number | null;
    scheduleLabel: string;
    sales: number;
    count: number;
    byModel: Map<string, { sales: number; count: number }>;
  };
  const shiftAggs: ShiftAgg[] = shiftsInRange.map(({ shift, startMs, endMs }) => {
    const win = findShiftScheduleWindow(startMs, endMs, slotsByChatter.get(shift.userId) ?? [], input.timeZone);
    return {
      shift,
      startMs,
      endMs,
      windowStart: win?.start ?? null,
      windowEnd: win?.end ?? null,
      saleWindowEnd: win?.saleEnd ?? win?.end ?? null,
      scheduleLabel: win?.label ?? summarizeSlots(slotsByChatter.get(shift.userId) ?? []),
      sales: 0,
      count: 0,
      byModel: new Map(),
    };
  });
  const shiftsByUser = new Map<string, ShiftAgg[]>();
  for (const agg of shiftAggs) {
    const list = shiftsByUser.get(agg.shift.userId) ?? [];
    list.push(agg);
    shiftsByUser.set(agg.shift.userId, list);
  }

  const addModel = (map: Map<string, { sales: number; count: number }>, modelId: string, amount: number) => {
    const current = map.get(modelId) ?? { sales: 0, count: 0 };
    current.sales = roundMoney(current.sales + amount);
    current.count += 1;
    map.set(modelId, current);
  };

  for (const sale of salesByChatter) {
    const raw = input.basis === "net" ? sale.net : sale.gross;
    if (!Number.isFinite(raw)) continue;
    const amount = roundMoney(raw);
    const saleMs = new Date(sale.at).getTime();
    const key = bucketKeyFor(granularity, sale.at, input.timeZone);
    const current = ensure(sale.employeeId, sale.name);
    current.total = roundMoney(current.total + amount);
    current.count += 1;
    if (key) current.byBucket.set(key, roundMoney((current.byBucket.get(key) ?? 0) + amount));
    const modelKey = sale.modelId || "unassigned";
    addModel(current.byModel, modelKey, amount);

    const userShifts = shiftsByUser.get(sale.employeeId) ?? [];
    const target =
      userShifts.find((agg) => saleMs >= agg.startMs - 60_000 && saleMs <= agg.endMs + 60_000) ??
      userShifts.find(
        (agg) =>
          agg.windowStart !== null &&
          agg.saleWindowEnd !== null &&
          saleMs >= agg.windowStart &&
          saleMs < agg.saleWindowEnd,
      );
    if (target) {
      target.sales = roundMoney(target.sales + amount);
      target.count += 1;
      addModel(target.byModel, modelKey, amount);
    }
  }

  // Full check-in -> check-out worked minutes per shift (never clipped across midnight).
  const shiftWorkedMinutes = (agg: ShiftAgg) => {
    if (
      agg.shift.status === "completed" &&
      typeof agg.shift.totalMinutes === "number" &&
      Number.isFinite(agg.shift.totalMinutes)
    ) {
      return Math.max(0, Math.round(agg.shift.totalMinutes));
    }
    const end = agg.shift.status === "completed" ? agg.endMs : Math.min(agg.endMs, nowMs);
    return end > agg.startMs ? Math.floor((end - agg.startMs) / 60_000) : 0;
  };

  const toBreakdown = (
    map: Map<string, { sales: number; count: number }>,
    prefix: string,
    assigned: AssignedAccount[] = [],
  ): ChatterModelBreakdown[] => {
    const ids = new Set<string>([...assigned.map((account) => account.modelId), ...map.keys()]);
    return [...ids]
      .filter((modelId) => !input.visibleModelIds || input.visibleModelIds.has(modelId))
      .map((modelId) => {
        const totals = map.get(modelId) ?? { sales: 0, count: 0 };
        return {
          id: `${prefix}:${modelId}`,
          modelId,
          accountName: modelId === "unassigned" ? "Sin cuenta" : modelName(modelId),
          sales: totals.sales,
          salesCount: totals.count,
        };
      })
      .sort(
        (a, b) =>
          b.sales - a.sales ||
          b.salesCount - a.salesCount ||
          a.accountName.localeCompare(b.accountName, "es"),
      );
  };

  const ranked = [...byEmployee.entries()]
    .filter(([, row]) => row.total > 0)
    .sort((a, b) => b[1].total - a[1].total || b[1].count - a[1].count || a[1].name.localeCompare(b[1].name, "es"));

  const series = ranked.slice(0, 3).map(([id, row]) => ({
    id,
    name: row.name,
    values: buckets.map((bucket) => row.byBucket.get(bucket.key) ?? 0),
  }));

  const rows: ChatterSummaryRow[] = [...byEmployee.entries()]
    .map(([id, row]) => {
      const userShifts = shiftsByUser.get(id) ?? [];
      const assigned = accountsByChatter.get(id) ?? [];
      const models = toBreakdown(row.byModel, id, assigned);
      return {
        id,
        name: row.name,
        schedule: summarizeSlots(slotsByChatter.get(id) ?? []),
        sales: row.total,
        salesCount: row.count,
        shifts: userShifts.length,
        workedMinutes: userShifts.reduce((sum, agg) => sum + shiftWorkedMinutes(agg), 0),
        modelsCount: models.length,
        models,
      };
    })
    .sort((a, b) => b.sales - a.sales || b.workedMinutes - a.workedMinutes || a.name.localeCompare(b.name, "es"));

  const shiftGroups: ChatterShiftGroup[] = shiftAggs
    .map((agg) => {
      const assigned = accountsByChatter.get(agg.shift.userId) ?? [];
      const models = toBreakdown(agg.byModel, agg.shift.id, assigned);
      return {
        id: agg.shift.id,
        shiftId: agg.shift.id,
        chatterUserId: agg.shift.userId,
        chatterName: byEmployee.get(agg.shift.userId)?.name ?? "Chatter",
        shiftStart: agg.shift.clockIn,
        shiftEnd: agg.shift.clockOut,
        scheduleLabel: agg.scheduleLabel,
        status: agg.shift.status,
        sales: agg.sales,
        salesCount: agg.count,
        workedMinutes: shiftWorkedMinutes(agg),
        accountsCount: models.length,
        models,
      };
    })
    .sort((a, b) => new Date(b.shiftStart).getTime() - new Date(a.shiftStart).getTime());

  // Shift log privacy: non-managers only see their own individual shift entries.
  const visibleShiftGroups = input.shiftLogUserId
    ? shiftGroups.filter((group) => group.chatterUserId === input.shiftLogUserId)
    : shiftGroups;

  return {
    labels: buckets.map((bucket) => bucket.label),
    series,
    ranking: ranked.map(([id, row]) => ({
      id,
      name: row.name,
      amount: row.total,
      salesCount: row.count,
      shifts: (shiftsByUser.get(id) ?? []).length,
    })),
    totalSales: roundMoney(rows.reduce((sum, row) => sum + row.sales, 0)),
    totalWorkedMinutes: rows.reduce((sum, row) => sum + row.workedMinutes, 0),
    totalShifts: shiftGroups.length,
    rows,
    shiftGroups: visibleShiftGroups,
  };
}

export async function loadCreatorReport(range: ReportRangeId, basis: EarningsBasis, timeZone: string): Promise<CreatorReport> {
  const profile = await loadMyProfile();
  const cacheKey = `${profile?.id ?? "anon"}:${range}:${timeZone}`;
  if (creatorCache && creatorCache.key === cacheKey && Date.now() - creatorCache.at < REPORT_CACHE_TTL_MS) {
    return creatorCache.byBasis[basis];
  }

  const currentWin = queryWindow(range, timeZone);
  const prevWin = previousQueryWindow(range, timeZone);

  const modelsPromise = supabase
    .from("models")
    .select("id,name,handle,avatar_url")
    .order("name", { ascending: true })
    .order("handle", { ascending: true })
    .order("id", { ascending: true });

  const minFrom =
    currentWin.from && prevWin
      ? currentWin.from < prevWin.from
        ? currentWin.from
        : prevWin.from
      : currentWin.from;
  const maxTo = prevWin && prevWin.to > currentWin.to ? prevWin.to : currentWin.to;

  const [modelsRes, allRows] = await Promise.all([
    modelsPromise,
    listModelEarnings(minFrom, maxTo, timeZone),
  ]);
  if (modelsRes.error) throw modelsRes.error;
  const modelsList = modelsRes.data ?? [];
  const visibleModelIds = new Set(modelsList.map((model) => String(model.id)));

  const curStart = currentWin.from ? new Date(currentWin.from).getTime() : null;
  const curEnd = new Date(currentWin.to).getTime();
  const prevStart = prevWin ? new Date(prevWin.from).getTime() : null;
  const prevEnd = prevWin ? new Date(prevWin.to).getTime() : null;

  const currentRows: ModelEarningRow[] = [];
  const prevRows: ModelEarningRow[] = [];
  for (const row of allRows) {
    if (!visibleModelIds.has(row.modelId)) continue;
    const ms = new Date(row.at).getTime();
    if (!Number.isFinite(ms)) continue;
    if ((curStart === null || ms >= curStart) && ms < curEnd) {
      currentRows.push(row);
    }
    if (prevStart !== null && prevEnd !== null && ms >= prevStart && ms < prevEnd) {
      prevRows.push(row);
    }
  }
  const byBasis: Record<EarningsBasis, CreatorReport> = {
    net: buildCreatorReportFromRows(range, "net", timeZone, modelsList, currentRows, prevWin ? prevRows : null),
    gross: buildCreatorReportFromRows(range, "gross", timeZone, modelsList, currentRows, prevWin ? prevRows : null),
  };

  creatorCache = { key: cacheKey, at: Date.now(), byBasis };
  return byBasis[basis];
}

function buildCreatorReportFromRows(
  range: ReportRangeId,
  basis: EarningsBasis,
  timeZone: string,
  modelsList: { id: unknown; name: unknown; handle: unknown; avatar_url: unknown }[],
  currentRows: ModelEarningRow[],
  prevRows: ModelEarningRow[] | null,
): CreatorReport {
  const amountOf = (row: ModelEarningRow) => {
    const raw = basis === "net" ? row.net : row.gross;
    return Number.isFinite(raw) ? raw : 0;
  };
  const sumPeriod = (rows: ModelEarningRow[]) => {
    let total = 0;
    let subscriptions = 0;
    let messages = 0;
    let tips = 0;
    for (const row of rows) {
      const value = amountOf(row);
      total += value;
      if (row.type === "sub") subscriptions += value;
      else if (row.type === "message") messages += value;
      else if (row.type === "tip") tips += value;
    }
    return {
      total: roundMoney(total),
      subscriptions: roundMoney(subscriptions),
      messages: roundMoney(messages),
      tips: roundMoney(tips),
    };
  };

  const cur = sumPeriod(currentRows);
  const prev = prevRows ? sumPeriod(prevRows) : null;
  const granularity = resolveBucketGranularity(
    range,
    currentRows.map((row) => row.at),
    timeZone,
  );
  const byBucket = new Map<string, number>();
  const bucketKeys: string[] = [];
  const perModel = new Map<string, { messageEarnings: number; totalEarnings: number }>();

  for (const row of currentRows) {
    const value = amountOf(row);
    const key = bucketKeyFor(granularity, row.at, timeZone);
    if (key) {
      bucketKeys.push(key);
      byBucket.set(key, roundMoney((byBucket.get(key) ?? 0) + value));
    }
    const modelTotals = perModel.get(row.modelId) ?? { messageEarnings: 0, totalEarnings: 0 };
    modelTotals.totalEarnings = roundMoney(modelTotals.totalEarnings + value);
    if (row.type === "message") {
      modelTotals.messageEarnings = roundMoney(modelTotals.messageEarnings + value);
    }
    perModel.set(row.modelId, modelTotals);
  }

  const buckets = collectBuckets(range, bucketKeys, timeZone, granularity);
  const trends = buckets.map((bucket) => ({
    label: bucket.label,
    amount: roundMoney(byBucket.get(bucket.key) ?? 0),
  }));

  const pages = modelsList
    .map((model) => {
      const id = String(model.id);
      const totals = perModel.get(id) ?? { messageEarnings: 0, totalEarnings: 0 };
      const name = String(model.name || model.handle || "Sin nombre").trim() || "Sin nombre";
      return {
        id,
        name,
        avatarUrl: (model.avatar_url as string | null) ?? null,
        messageEarnings: totals.messageEarnings,
        totalEarnings: totals.totalEarnings,
      };
    })
    .sort((a, b) => b.totalEarnings - a.totalEarnings || a.name.localeCompare(b.name, "es"));

  return {
    total: cur.total,
    totalChange: prev ? percentChange(cur.total, prev.total) : null,
    subscriptions: cur.subscriptions,
    subscriptionsChange: prev ? percentChange(cur.subscriptions, prev.subscriptions) : null,
    messages: cur.messages,
    messagesChange: prev ? percentChange(cur.messages, prev.messages) : null,
    tips: cur.tips,
    tipsChange: prev ? percentChange(cur.tips, prev.tips) : null,
    trends,
    messagesAmount: cur.messages,
    otherAmount: roundMoney(Math.max(0, cur.total - cur.messages)),
    pages,
  };
}

function percentChange(current: number, previous: number): number | null {
  if (previous <= 0) return current > 0 ? 100 : null;
  return roundMoney(((current - previous) / previous) * 100);
}

async function listModelEarnings(
  from: string | null,
  to: string,
  timeZone = DEFAULT_TIME_ZONE,
): Promise<ModelEarningRow[]> {
  const pageSize = 1000;
  const rawRows: {
    modelId: string;
    txId: string;
    type: string;
    gross: number;
    net: number;
    at: string;
    dayKey: string;
  }[] = [];

  for (let page = 0; page < 50; page += 1) {
    let query = supabase
      .from("model_transactions")
      .select("id,model_id,of_transaction_id,type,gross_amount,net_amount,created_at")
      .neq("created_at", "1970-01-01T00:00:00Z")
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(page * pageSize, page * pageSize + pageSize - 1);
    if (from) query = query.gte("created_at", from);
    if (to) query = query.lt("created_at", to);
    const { data, error } = await query;
    if (error) throw error;
    const batch = data ?? [];
    for (const row of batch) {
      const at = row.created_at as string;
      const date = new Date(at);
      if (Number.isNaN(date.getTime())) continue;
      const parts = operationalDayParts(date, timeZone);
      rawRows.push({
        modelId: row.model_id as string,
        txId: String(row.of_transaction_id ?? ""),
        type: String(row.type ?? ""),
        gross: Number(row.gross_amount ?? 0),
        net: Number(row.net_amount ?? 0),
        at,
        dayKey: dayKeyFromParts(parts),
      });
    }
    if (batch.length < pageSize) break;
  }

  const earliestRealMsByModel = new Map<string, number>();
  const realModelTypeDays = new Set<string>();
  for (const row of rawRows) {
    if (!row.txId.startsWith("chart:")) {
      realModelTypeDays.add(`${row.modelId}:${row.type}:${row.dayKey}`);
      const ms = new Date(row.at).getTime();
      if (Number.isFinite(ms)) {
        const prev = earliestRealMsByModel.get(row.modelId);
        if (prev === undefined || ms < prev) {
          earliestRealMsByModel.set(row.modelId, ms);
        }
      }
    }
  }

  const nowParts = operationalDayParts(new Date(), timeZone);
  const todayKey = dayKeyFromParts(nowParts);
  const yesterdayKey = dayKeyFromParts(zonedParts(addZonedDays(nowParts, -1, timeZone), timeZone));

  const out: ModelEarningRow[] = [];
  for (const row of rawRows) {
    if (row.txId.startsWith("chart:")) {
      if (row.dayKey === todayKey || row.dayKey === yesterdayKey) continue;
      if (realModelTypeDays.has(`${row.modelId}:${row.type}:${row.dayKey}`)) continue;
      const earliestRealMs = earliestRealMsByModel.get(row.modelId);
      const rowMs = new Date(row.at).getTime();
      if (earliestRealMs !== undefined && Number.isFinite(rowMs) && rowMs >= earliestRealMs - 24 * 3_600_000) {
        continue;
      }
    }
    out.push({
      modelId: row.modelId,
      type: row.type,
      gross: row.gross,
      net: row.net,
      at: row.at,
    });
  }
  return out;
}

export type DropperShiftRecord = {
  id: string;
  shiftId: string;
  dropperUserId: string;
  dropperName: string;
  modelId: string;
  accountName: string;
  shiftStart: string;
  shiftEnd: string | null;
  scheduleLabel: string;
  status: "active" | "completed";
  publicationsCount: number;
  subscriptionsCount: number;
  updatedAt?: string;
};

export type DropperShiftEntry = {
  id: string;
  shiftId: string;
  dropperUserId: string;
  dropperName: string;
  modelId: string;
  accountName: string;
  shiftStart: string;
  shiftEnd: string | null;
  scheduleLabel: string;
  status: "active" | "completed";
  publicationsCount: number;
  subscriptionsCount: number;
  isActualShift: boolean;
};

export type DropperModelBreakdown = {
  id: string;
  modelId: string;
  accountName: string;
  publicationsCount: number;
  subscriptionsCount: number;
};

export type DropperSummaryRow = {
  id: string;
  name: string;
  schedule: string;
  posts: number;
  fans: number;
  shifts: number;
  modelsCount: number;
  models: DropperModelBreakdown[];
};

export type DropperShiftGroup = {
  id: string;
  shiftId: string;
  dropperUserId: string;
  dropperName: string;
  shiftStart: string;
  shiftEnd: string | null;
  scheduleLabel: string;
  status: "active" | "completed";
  publicationsCount: number;
  subscriptionsCount: number;
  accountsCount: number;
  isActualShift: boolean;
  models: DropperModelBreakdown[];
};

export type DropperRankingEntry = {
  id: string;
  name: string;
  fans: number;
  posts: number;
  shifts: number;
};

export type DropperReport = {
  labels: string[];
  series: { id: string; name: string; values: number[] }[];
  ranking: DropperRankingEntry[];
  totalPosts: number;
  totalFans: number;
  totalShifts: number;
  rows: DropperSummaryRow[];
  shiftGroups: DropperShiftGroup[];
  shiftRecords: DropperShiftEntry[];
};

type AssignedAccount = {
  modelId: string;
  name: string;
};

type ScheduleSlot = {
  day: number;
  start: number;
  end: number;
  graceBeforeMinutes?: number;
  graceAfterMinutes?: number;
};

type DropperShiftRow = {
  id: string;
  userId: string;
  clockIn: string;
  clockOut: string | null;
  status: "active" | "completed";
  totalMinutes?: number | null;
};

type ActivityEvent = {
  kind: "post" | "fan";
  at: string;
  authorUserId: string | null;
  modelId: string;
};

export async function loadDropperReport(range: ReportRangeId, timeZone: string): Promise<DropperReport> {
  const profile = await loadMyProfile();
  if (!profile) throw new Error("No hay una sesión activa");
  const manager = isManager(profile.role);
  // Droppers see every peer in the ranking/summary; only the shift log stays private.
  const people = manager || profile.role === "dropper" ? await listActiveByRole("dropper") : [];
  const ids = people.map((person) => person.id);
  const shiftLogUserId = manager ? null : profile.id;
  if (ids.length === 0) {
    return buildDropperReport({
      range,
      timeZone,
      people: [],
      slotsByPerson: new Map(),
      accountsByPerson: new Map(),
      shifts: [],
      storedRecords: [],
      activity: [],
      shiftLogUserId,
    });
  }

  const [slotsByPerson, accountsByPerson, shifts, activity, storedRemote, dismissedShifts] = await Promise.all([
    listScheduleSlots(ids, "dropper"),
    listDropperReportAccounts(ids),
    listDropperShifts(ids, range, timeZone),
    listDropperActivity(range, timeZone),
    listRemoteDropperShiftRecords(ids, range, timeZone),
    listDismissedDropperShifts(ids),
  ]);
  const report = buildDropperReport({
    range,
    timeZone,
    people,
    slotsByPerson,
    accountsByPerson,
    shifts,
    storedRecords: storedRemote,
    dismissedShifts,
    activity,
    shiftLogUserId,
    visibleModelIds: manager ? null : new Set(
      [...accountsByPerson.values()].flatMap((accounts) => accounts.map((account) => account.modelId)),
    ),
  });
  const ownModelIds = new Set((accountsByPerson.get(profile.id) ?? []).map((account) => account.modelId));
  const persistableRecords = manager
    ? report.shiftRecords
    : report.shiftRecords.filter((entry) => entry.dropperUserId === profile.id && ownModelIds.has(entry.modelId));
  void persistDropperShiftEntriesIfChanged(persistableRecords, storedRemote);
  return report;
}

export async function deleteDropperShiftGroup(group: DropperShiftGroup): Promise<void> {
  await deleteShift(group.shiftId, {
    dropperUserId: group.dropperUserId,
    shiftStart: group.shiftStart,
    shiftEnd: group.shiftEnd,
  });
  const prefix = `${group.shiftId}:`;
  for (const key of [...lastSavedShiftFingerprints.keys()]) {
    if (key.startsWith(prefix)) {
      lastSavedShiftFingerprints.delete(key);
    }
  }
}

export async function loadDropperShiftsForDate(dateKey: string, timeZone: string): Promise<DropperShiftGroup[]> {
  const customWindow = shiftDayWindowForDate(dateKey, timeZone);
  if (!customWindow) return [];
  const profile = await loadMyProfile();
  if (!profile) throw new Error("No hay una sesión activa");
  const manager = isManager(profile.role);
  const people = manager || profile.role === "dropper" ? await listActiveByRole("dropper") : [];
  const ids = people.map((person) => person.id);
  const shiftLogUserId = manager ? null : profile.id;
  if (ids.length === 0) return [];

  const [slotsByPerson, accountsByPerson, shifts, activity, storedRemote, dismissedShifts] = await Promise.all([
    listScheduleSlots(ids, "dropper"),
    listDropperReportAccounts(ids),
    listDropperShifts(ids, customWindow, timeZone),
    listDropperActivity(customWindow, timeZone),
    listRemoteDropperShiftRecords(ids, customWindow, timeZone),
    listDismissedDropperShifts(ids),
  ]);

  return buildDropperReport({
    range: "today",
    customWindow,
    timeZone,
    people,
    slotsByPerson,
    accountsByPerson,
    shifts,
    storedRecords: storedRemote,
    dismissedShifts,
    activity,
    shiftLogUserId,
    visibleModelIds: manager
      ? null
      : new Set([...accountsByPerson.values()].flatMap((accounts) => accounts.map((account) => account.modelId))),
  }).shiftGroups;
}

export async function syncDropperShiftRecords(
  timeZone = localStorage.getItem("cf-report-tz") || DEFAULT_TIME_ZONE,
): Promise<void> {
  try {
    await loadDropperReport("today", timeZone);
  } catch {
    // Background shift record sync should never block UI interactions.
  }
}

export function buildDropperReport(input: {
  range: ReportRangeId;
  customWindow?: { from: string | null; to: string };
  timeZone: string;
  people: { id: string; name: string }[];
  slotsByPerson: Map<string, ScheduleSlot[]>;
  accountsByPerson: Map<string, AssignedAccount[]>;
  shifts?: DropperShiftRow[];
  storedRecords?: DropperShiftRecord[];
  dismissedShifts?: LocalDismissedShift[];
  activity: ActivityEvent[];
  shiftLogUserId?: string | null;
  visibleModelIds?: ReadonlySet<string> | null;
  now?: Date;
}): DropperReport {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const minDropperMs = dropperMinDate(input.timeZone).getTime();
  const { from, to } = input.customWindow ?? queryWindow(input.range, input.timeZone, now);
  const rawRangeStartMs = from ? new Date(from).getTime() : null;
  const rangeStartMs =
    rawRangeStartMs === null ? minDropperMs : Math.max(rawRangeStartMs, minDropperMs);
  const rangeEndMs = new Date(to).getTime();

  const dismissedKeySet = new Set<string>();
  for (const dismissed of input.dismissedShifts ?? []) {
    if (!dismissed.dropperUserId || !dismissed.shiftKey) continue;
    dismissedKeySet.add(`${dismissed.dropperUserId}:${dismissed.shiftKey}`);
  }
  const isShiftDismissed = (dropperUserId: string, shiftId: string): boolean =>
    dismissedKeySet.has(`${dropperUserId}:${shiftId}`);

  const peopleById = new Map(input.people.map((person) => [person.id, person]));
  const counted = input.activity.filter((event) => {
    const ms = new Date(event.at).getTime();
    return Number.isFinite(ms) && ms >= minDropperMs;
  });

  const dropperSummaries = new Map<
    string,
    {
      id: string;
      name: string;
      schedule: string;
      posts: number;
      fans: number;
      shiftIds: Set<string>;
      byBucket: Map<string, number>;
      models: Map<string, { modelId: string; accountName: string; posts: number; fans: number }>;
    }
  >();

  const ensureDropper = (personId: string, personName: string) => {
    const existing = dropperSummaries.get(personId);
    if (existing) {
      if (existing.name === "Sin nombre" && personName && personName !== "Sin nombre") {
        existing.name = personName;
      }
      return existing;
    }
    const created = {
      id: personId,
      name: personName,
      schedule: summarizeSlots(input.slotsByPerson.get(personId) ?? []),
      posts: 0,
      fans: 0,
      shiftIds: new Set<string>(),
      byBucket: new Map<string, number>(),
      models: new Map<string, { modelId: string; accountName: string; posts: number; fans: number }>(),
    };
    dropperSummaries.set(personId, created);
    return created;
  };

  const ensureDropperAccount = (personId: string, personName: string, account: AssignedAccount) => {
    const dropper = ensureDropper(personId, personName);
    if (account.modelId) {
      const existingModel = dropper.models.get(account.modelId);
      if (existingModel) {
        if (existingModel.accountName === "Cuenta" && account.name !== "Cuenta") {
          existingModel.accountName = account.name;
        }
      } else {
        dropper.models.set(account.modelId, {
          modelId: account.modelId,
          accountName: account.name,
          posts: 0,
          fans: 0,
        });
      }
    }
    return dropper;
  };

  for (const person of input.people) {
    ensureDropper(person.id, person.name);
    for (const account of input.accountsByPerson.get(person.id) ?? []) {
      ensureDropperAccount(person.id, person.name, account);
    }
  }

  type MutableShiftEntry = DropperShiftEntry & {
    startMs: number;
    endMs: number;
    slotStartMs: number | null;
    slotEndMs: number | null;
    fanSlotStartMs: number | null;
    fanSlotEndMs: number | null;
    livePosts: number;
    liveFans: number;
  };

  const shiftEntries = new Map<string, MutableShiftEntry>();
  const actualShiftsByPerson = new Map<string, MutableShiftEntry[]>();

  const registerShiftEntry = (entry: MutableShiftEntry) => {
    const existing = shiftEntries.get(entry.id);
    if (existing) return existing;
    shiftEntries.set(entry.id, entry);
    if (entry.isActualShift) {
      const list = actualShiftsByPerson.get(entry.dropperUserId) ?? [];
      list.push(entry);
      actualShiftsByPerson.set(entry.dropperUserId, list);
    }
    return entry;
  };

  // 1. Seed one record per actual check-in shift × assigned account (never invent past unclocked shifts).
  for (const shift of input.shifts ?? []) {
    const person = peopleById.get(shift.userId);
    if (!person) continue;
    const startMs = new Date(shift.clockIn).getTime();
    if (!Number.isFinite(startMs) || startMs < minDropperMs) continue;
    const rawEndMs = shift.clockOut ? new Date(shift.clockOut).getTime() : null;
    const endMs = rawEndMs && Number.isFinite(rawEndMs) ? rawEndMs : Math.max(nowMs, startMs);
    if (startMs < rangeStartMs || startMs >= rangeEndMs) continue;
    if (isShiftDismissed(person.id, shift.id)) continue;
    const slots = input.slotsByPerson.get(person.id) ?? [];
    const slotMatch = findShiftScheduleWindow(startMs, endMs, slots, input.timeZone);
    const scheduleLabel = slotMatch?.label || summarizeSlots(slots);
    const assigned = input.accountsByPerson.get(person.id) ?? [];
    const targets: AssignedAccount[] =
      assigned.length > 0 ? assigned : [{ modelId: "", name: "Sin cuenta" }];
    for (const account of targets) {
      ensureDropperAccount(person.id, person.name, account);
      const id = `${shift.id}:${account.modelId || "unassigned"}`;
      registerShiftEntry({
        id,
        shiftId: shift.id,
        dropperUserId: person.id,
        dropperName: person.name,
        modelId: account.modelId,
        accountName: account.name,
        shiftStart: shift.clockIn,
        shiftEnd: shift.clockOut,
        scheduleLabel,
        status: shift.status === "completed" || shift.clockOut ? "completed" : "active",
        publicationsCount: 0,
        subscriptionsCount: 0,
        isActualShift: true,
        startMs,
        endMs,
        slotStartMs: slotMatch?.start ?? null,
        slotEndMs: slotMatch?.end ?? null,
        fanSlotStartMs: slotMatch?.fanStart ?? null,
        fanSlotEndMs: slotMatch?.fanEnd ?? null,
        livePosts: 0,
        liveFans: 0,
      });
    }
  }

  const resolveAccountForEvent = (personId: string, modelId: string): AssignedAccount => {
    const accounts = input.accountsByPerson.get(personId) ?? [];
    const exact = accounts.find((account) => account.modelId === modelId);
    if (exact) return exact;
    if (accounts.length === 1) return accounts[0];
    return { modelId, name: "Cuenta" };
  };

  const findMatchingActualShift = (
    personId: string,
    account: AssignedAccount,
    whenMs: number,
  ): MutableShiftEntry | null => {
    const candidates = (actualShiftsByPerson.get(personId) ?? []).filter(
      (entry) =>
        entry.modelId === account.modelId &&
        whenMs >= entry.startMs - 60_000 &&
        whenMs <= entry.endMs + 60_000,
    );
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.startMs - a.startMs);
    return candidates[0];
  };

  const findMatchingShiftForFan = (
    personId: string,
    account: AssignedAccount,
    whenMs: number,
  ): MutableShiftEntry | null => {
    const direct = findMatchingActualShift(personId, account, whenMs);
    if (direct) return direct;
    const bySchedule = (actualShiftsByPerson.get(personId) ?? []).filter(
      (entry) =>
        entry.modelId === account.modelId &&
        entry.fanSlotStartMs !== null &&
        entry.fanSlotEndMs !== null &&
        whenMs >= entry.fanSlotStartMs &&
        whenMs < entry.fanSlotEndMs,
    );
    if (bySchedule.length === 0) return null;
    bySchedule.sort((a, b) => a.startMs - b.startMs);
    return bySchedule[0];
  };

  const findMatchingShiftForPost = (
    personId: string,
    account: AssignedAccount,
    whenMs: number,
  ): MutableShiftEntry | null => {
    const direct = findMatchingActualShift(personId, account, whenMs);
    if (direct) return direct;
    const bySchedule = (actualShiftsByPerson.get(personId) ?? []).filter(
      (entry) =>
        entry.modelId === account.modelId &&
        entry.slotStartMs !== null &&
        entry.slotEndMs !== null &&
        whenMs >= entry.slotStartMs &&
        whenMs <= Math.max(entry.slotEndMs, entry.endMs) + 60_000,
    );
    if (bySchedule.length === 0) return null;
    bySchedule.sort((a, b) => a.startMs - b.startMs);
    return bySchedule[0];
  };

  // 2. Attribute publications ONLY to real check-in shifts (never synthesize unclocked shifts).
  for (const event of counted) {
    if (event.kind !== "post") continue;
    const when = new Date(event.at);
    const whenMs = when.getTime();
    const authors =
      event.authorUserId && peopleById.has(event.authorUserId)
        ? [event.authorUserId]
        : droppersForPublication(
            event.modelId,
            when,
            input.timeZone,
            input.people,
            input.accountsByPerson,
            input.slotsByPerson,
            actualShiftsByPerson,
          );
    for (const authorId of authors) {
      const person = peopleById.get(authorId);
      if (!person) continue;
      const account = resolveAccountForEvent(authorId, event.modelId);
      ensureDropperAccount(authorId, person.name, account);
      const actualShift = findMatchingShiftForPost(authorId, account, whenMs);
      if (actualShift) {
        actualShift.livePosts += 1;
        actualShift.publicationsCount = actualShift.livePosts;
      }
    }
  }

  // 3. Attribute fan subscriptions ONLY to real check-in shifts & chart timestamps.
  const chartFanEvents: { dropperId: string; at: string; count: number }[] = [];
  for (const event of counted) {
    if (event.kind !== "fan") continue;
    const when = new Date(event.at);
    const whenMs = when.getTime();
    for (const person of input.people) {
      const accounts = input.accountsByPerson.get(person.id) ?? [];
      const account = accounts.find((candidate) => candidate.modelId === event.modelId);
      if (!account) continue;
      const actualShift = findMatchingShiftForFan(person.id, account, whenMs);
      if (actualShift) {
        actualShift.liveFans += 1;
        actualShift.subscriptionsCount = actualShift.liveFans;
        chartFanEvents.push({ dropperId: person.id, at: event.at, count: 1 });
      }
    }
  }

  // 4. Merge persisted real shift records from Supabase (>= 2026-11-26 only).
  for (const stored of input.storedRecords ?? []) {
    if (!peopleById.has(stored.dropperUserId)) continue;
    if (!isShiftUuid(stored.shiftId)) continue;
    const person = peopleById.get(stored.dropperUserId)!;
    const startMs = new Date(stored.shiftStart).getTime();
    if (!Number.isFinite(startMs) || startMs < minDropperMs) continue;
    const endMs = stored.shiftEnd ? new Date(stored.shiftEnd).getTime() : Math.max(nowMs, startMs);
    if (isShiftDismissed(person.id, stored.shiftId)) {
      continue;
    }
    if (startMs < rangeStartMs || startMs >= rangeEndMs) continue;

    const assignedAccounts = input.accountsByPerson.get(person.id) ?? [];
    const isCurrentlyAssigned = assignedAccounts.some((account) => account.modelId === stored.modelId);
    if (!isCurrentlyAssigned && stored.publicationsCount <= 0) {
      continue;
    }
    const matchedAccount =
      assignedAccounts.find((account) => account.modelId === stored.modelId) ?? {
        modelId: stored.modelId,
        name: stored.accountName || "Cuenta",
      };
    const key = `${stored.shiftId}:${matchedAccount.modelId || "unassigned"}`;
    const existing = shiftEntries.get(key);
    if (existing) {
      if (existing.status !== "active") {
        existing.publicationsCount = Math.max(existing.publicationsCount, stored.publicationsCount);
        existing.subscriptionsCount = Math.max(existing.subscriptionsCount, stored.subscriptionsCount);
      }
      if (!existing.scheduleLabel && stored.scheduleLabel) {
        existing.scheduleLabel = stored.scheduleLabel;
      }
    } else {
      ensureDropperAccount(person.id, person.name, matchedAccount);
      shiftEntries.set(key, {
        id: key,
        shiftId: stored.shiftId,
        dropperUserId: person.id,
        dropperName: stored.dropperName || person.name,
        modelId: matchedAccount.modelId,
        accountName: matchedAccount.name,
        shiftStart: stored.shiftStart,
        shiftEnd: stored.shiftEnd,
        scheduleLabel: stored.scheduleLabel || summarizeSlots(input.slotsByPerson.get(person.id) ?? []),
        status: stored.status === "completed" ? "completed" : "active",
        publicationsCount: Math.max(0, stored.publicationsCount),
        subscriptionsCount: Math.max(0, stored.subscriptionsCount),
        isActualShift: !stored.shiftId.startsWith("sched:") && !stored.shiftId.startsWith("day:"),
        startMs,
        endMs,
        slotStartMs: null,
        slotEndMs: null,
        fanSlotStartMs: null,
        fanSlotEndMs: null,
        livePosts: 0,
        liveFans: 0,
      });
    }
  }

  // 5. Roll up shift records into per-dropper summaries, grouped shift records, and chart buckets.
  const orderedShifts = [...shiftEntries.values()].sort(
    (left, right) =>
      right.startMs - left.startMs ||
      left.dropperName.localeCompare(right.dropperName, "es") ||
      left.accountName.localeCompare(right.accountName, "es"),
  );

  type MutableShiftGroup = {
    id: string;
    shiftId: string;
    dropperUserId: string;
    dropperName: string;
    shiftStart: string;
    shiftEnd: string | null;
    startMs: number;
    endMs: number;
    scheduleLabel: string;
    status: "active" | "completed";
    publicationsCount: number;
    subscriptionsCount: number;
    isActualShift: boolean;
    models: Map<string, DropperModelBreakdown>;
  };

  const shiftGroupMap = new Map<string, MutableShiftGroup>();

  for (const shift of orderedShifts) {
    const account: AssignedAccount = {
      modelId: shift.modelId,
      name: shift.accountName,
    };
    const dropper = ensureDropperAccount(shift.dropperUserId, shift.dropperName, account);
    dropper.posts += shift.publicationsCount;
    dropper.fans += shift.subscriptionsCount;
    dropper.shiftIds.add(shift.shiftId);
    if (shift.modelId) {
      const modelRow = dropper.models.get(shift.modelId);
      if (modelRow) {
        modelRow.posts += shift.publicationsCount;
        modelRow.fans += shift.subscriptionsCount;
      }
    }

    const extraPersistedFans = Math.max(0, shift.subscriptionsCount - shift.liveFans);
    if (extraPersistedFans > 0) {
      chartFanEvents.push({
        dropperId: shift.dropperUserId,
        at: shift.shiftStart,
        count: extraPersistedFans,
      });
    }

    const groupKey = `${shift.dropperUserId}:${shift.shiftId}`;
    let group = shiftGroupMap.get(groupKey);
    if (!group) {
      group = {
        id: groupKey,
        shiftId: shift.shiftId,
        dropperUserId: shift.dropperUserId,
        dropperName: shift.dropperName,
        shiftStart: shift.shiftStart,
        shiftEnd: shift.shiftEnd,
        startMs: shift.startMs,
        endMs: shift.endMs,
        scheduleLabel: shift.scheduleLabel,
        status: shift.status,
        publicationsCount: 0,
        subscriptionsCount: 0,
        isActualShift: shift.isActualShift,
        models: new Map(),
      };
      shiftGroupMap.set(groupKey, group);
    } else {
      if (shift.startMs < group.startMs) {
        group.startMs = shift.startMs;
        group.shiftStart = shift.shiftStart;
      }
      if (shift.status === "active") {
        group.status = "active";
        group.shiftEnd = null;
      } else if (group.status !== "active" && shift.shiftEnd && shift.endMs >= group.endMs) {
        group.endMs = shift.endMs;
        group.shiftEnd = shift.shiftEnd;
      }
      if ((!group.scheduleLabel || group.scheduleLabel === "Sin horario") && shift.scheduleLabel) {
        group.scheduleLabel = shift.scheduleLabel;
      }
      group.isActualShift = group.isActualShift || shift.isActualShift;
    }

    group.publicationsCount += shift.publicationsCount;
    group.subscriptionsCount += shift.subscriptionsCount;

    if (shift.modelId) {
      const existingModel = group.models.get(shift.modelId);
      if (existingModel) {
        existingModel.publicationsCount += shift.publicationsCount;
        existingModel.subscriptionsCount += shift.subscriptionsCount;
        if (existingModel.accountName === "Cuenta" && shift.accountName !== "Cuenta") {
          existingModel.accountName = shift.accountName;
        }
      } else {
        group.models.set(shift.modelId, {
          id: `${groupKey}:${shift.modelId}`,
          modelId: shift.modelId,
          accountName: shift.accountName,
          publicationsCount: shift.publicationsCount,
          subscriptionsCount: shift.subscriptionsCount,
        });
      }
    }
  }

  const sortModelBreakdowns = (models: DropperModelBreakdown[]) =>
    models.filter((model) => !input.visibleModelIds || input.visibleModelIds.has(model.modelId)).sort(
      (a, b) =>
        b.subscriptionsCount - a.subscriptionsCount ||
        b.publicationsCount - a.publicationsCount ||
        a.accountName.localeCompare(b.accountName, "es"),
    );

  const shiftGroups: DropperShiftGroup[] = [...shiftGroupMap.values()]
    .sort((left, right) => right.startMs - left.startMs || left.dropperName.localeCompare(right.dropperName, "es"))
    .map((group) => {
      const models = sortModelBreakdowns([...group.models.values()]);
      return {
        id: group.id,
        shiftId: group.shiftId,
        dropperUserId: group.dropperUserId,
        dropperName: group.dropperName,
        shiftStart: group.shiftStart,
        shiftEnd: group.shiftEnd,
        scheduleLabel: group.scheduleLabel,
        status: group.status,
        publicationsCount: group.publicationsCount,
        subscriptionsCount: group.subscriptionsCount,
        accountsCount: models.length,
        isActualShift: group.isActualShift,
        models,
      };
    });

  const granularity = resolveBucketGranularity(
    input.range,
    chartFanEvents.map((event) => event.at),
    input.timeZone,
  );
  const chartFanKeys: string[] = [];
  for (const event of chartFanEvents) {
    const key = bucketKeyFor(granularity, event.at, input.timeZone);
    if (!key) continue;
    chartFanKeys.push(key);
    const dropper = dropperSummaries.get(event.dropperId);
    if (dropper) {
      dropper.byBucket.set(key, (dropper.byBucket.get(key) ?? 0) + event.count);
    }
  }

  const firstDropperCheckInMs = orderedShifts.reduce<number | null>(
    (earliest, entry) => (earliest === null || entry.startMs < earliest ? entry.startMs : earliest),
    null,
  );
  const buckets = collectBuckets(input.range, chartFanKeys, input.timeZone, granularity, now, firstDropperCheckInMs);
  const rankedDroppers = [...dropperSummaries.values()]
    .filter((row) => row.fans > 0 || row.posts > 0)
    .sort((a, b) => b.fans - a.fans || b.posts - a.posts || a.name.localeCompare(b.name, "es"));

  const series = rankedDroppers
    .filter((row) => row.fans > 0)
    .slice(0, 3)
    .map((row) => ({
      id: row.id,
      name: row.name,
      values: buckets.map((bucket) => row.byBucket.get(bucket.key) ?? 0),
    }));

  const ranking: DropperRankingEntry[] = rankedDroppers.map((row) => ({
    id: row.id,
    name: row.name,
    fans: row.fans,
    posts: row.posts,
    shifts: row.shiftIds.size,
  }));

  const rows: DropperSummaryRow[] = [...dropperSummaries.values()]
    .sort((a, b) => b.fans - a.fans || b.posts - a.posts || a.name.localeCompare(b.name, "es"))
    .map((row) => {
      const models = sortModelBreakdowns(
        [...row.models.values()].map((model) => ({
          id: `${row.id}:${model.modelId}`,
          modelId: model.modelId,
          accountName: model.accountName,
          publicationsCount: model.posts,
          subscriptionsCount: model.fans,
        })),
      );
      return {
        id: row.id,
        name: row.name,
        schedule: row.schedule,
        posts: row.posts,
        fans: row.fans,
        shifts: row.shiftIds.size,
        modelsCount: models.length,
        models,
      };
    });

  // Shift log privacy: non-managers only see their own individual shift entries.
  const visibleShiftGroups = input.shiftLogUserId
    ? shiftGroups.filter((group) => group.dropperUserId === input.shiftLogUserId)
    : shiftGroups;

  return {
    labels: buckets.map((bucket) => bucket.label),
    series,
    ranking,
    totalPosts: rows.reduce((sum, row) => sum + row.posts, 0),
    totalFans: rows.reduce((sum, row) => sum + row.fans, 0),
    totalShifts: shiftGroups.length,
    rows,
    shiftGroups: visibleShiftGroups,
    shiftRecords: orderedShifts
      .filter((entry) => !input.visibleModelIds || input.visibleModelIds.has(entry.modelId))
      .map(
        ({
          startMs: _s,
          endMs: _e,
          slotStartMs: _ss,
          slotEndMs: _se,
          fanSlotStartMs: _fss,
          fanSlotEndMs: _fse,
          livePosts: _lp,
          liveFans: _lf,
          ...entry
        }) => entry,
      ),
  };
}

function droppersForPublication(
  modelId: string,
  when: Date,
  timeZone: string,
  people: { id: string; name: string }[],
  accountsByPerson: Map<string, AssignedAccount[]>,
  slotsByPerson: Map<string, ScheduleSlot[]>,
  actualShiftsByPerson: Map<string, { startMs: number; endMs: number }[]>,
): string[] {
  const assigned = people
    .filter((person) => (accountsByPerson.get(person.id) ?? []).some((account) => account.modelId === modelId))
    .map((person) => person.id);
  const whenMs = when.getTime();
  const inActualShift = assigned.filter((id) =>
    (actualShiftsByPerson.get(id) ?? []).some(
      (shift) => whenMs >= shift.startMs - 60_000 && whenMs <= shift.endMs + 60_000,
    ),
  );
  if (inActualShift.length > 0) return inActualShift;
  const onShift = assigned.filter((id) => shiftWindow(when, slotsByPerson.get(id) ?? [], timeZone));
  if (onShift.length > 0) return onShift;
  return assigned.length === 1 ? assigned : [];
}

const NIGHT_DROPPER_START_MINUTES = 18 * 60;
const NIGHT_DROPPER_END_MINUTES = 2 * 60;
const NIGHT_DROPPER_LEGACY_GRACE_AFTER_MINUTES = 120;
const NIGHT_CHATTER_SALE_END_MINUTES = 5 * 60;

type ShiftOccurrenceWindow = {
  start: number;
  end: number;
  fanStart: number;
  fanEnd: number;
  saleEnd: number;
  label: string;
};

function fanBeforeMinutesForSlot(slot: ScheduleSlot): number {
  const value = slot.graceBeforeMinutes;
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.round(value));
  }
  return 0;
}

function fanAfterMinutesForSlot(slot: ScheduleSlot): number {
  const value = slot.graceAfterMinutes;
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.round(value));
  }
  if (slot.start === NIGHT_DROPPER_START_MINUTES && slot.end === NIGHT_DROPPER_END_MINUTES) {
    return NIGHT_DROPPER_LEGACY_GRACE_AFTER_MINUTES;
  }
  return 0;
}

function chatterSaleAfterMinutesForSlot(slot: ScheduleSlot): number {
  const value = slot.graceAfterMinutes;
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.round(value));
  }
  if (slot.start > slot.end && slot.end > 0 && slot.end < NIGHT_CHATTER_SALE_END_MINUTES) {
    return NIGHT_CHATTER_SALE_END_MINUTES - slot.end;
  }
  return 0;
}

function findShiftScheduleWindow(
  startMs: number,
  endMs: number,
  slots: ScheduleSlot[],
  timeZone: string,
): ShiftOccurrenceWindow | null {
  const atStart = shiftWindow(new Date(startMs), slots, timeZone);
  if (atStart) return atStart;
  const earlyGraceMs = 90 * 60_000;
  const upcoming = shiftWindow(new Date(startMs + earlyGraceMs), slots, timeZone);
  if (upcoming && upcoming.start >= startMs && upcoming.start - startMs <= earlyGraceMs) {
    return upcoming;
  }
  if (endMs > startMs) {
    const atMid = shiftWindow(new Date(Math.round((startMs + endMs) / 2)), slots, timeZone);
    if (atMid) return atMid;
    return shiftWindow(new Date(endMs), slots, timeZone);
  }
  return null;
}

function matchingShiftWindows(
  when: Date,
  slots: ScheduleSlot[],
  timeZone: string,
  mode: "default" | "dropperFans" | "chatterSales" = "default",
): ShiftOccurrenceWindow[] {
  const whenMs = when.getTime();
  if (!Number.isFinite(whenMs)) return [];
  const baseParts = zonedParts(when, timeZone);
  const matches: ShiftOccurrenceWindow[] = [];

  for (const dayOffset of [-1, 0, 1]) {
    const occParts = dayOffset === 0 ? baseParts : zonedParts(addZonedDays(baseParts, dayOffset, timeZone), timeZone);
    const occDow = (new Date(Date.UTC(occParts.year, occParts.month - 1, occParts.day)).getUTCDay() + 6) % 7;
    const nextParts = zonedParts(addZonedDays(occParts, 1, timeZone), timeZone);

    for (const slot of slots) {
      if (slot.start === slot.end || slot.day !== occDow) continue;
      const start = atMinutes(occParts, slot.start, timeZone).getTime();
      const end = atMinutes(slot.end > slot.start ? occParts : nextParts, slot.end, timeZone).getTime();
      const fanStart = start - fanBeforeMinutesForSlot(slot) * 60_000;
      const fanEnd = end + fanAfterMinutesForSlot(slot) * 60_000;
      const saleEnd = end + chatterSaleAfterMinutesForSlot(slot) * 60_000;
      const matchStart = mode === "dropperFans" ? fanStart : start;
      const matchEnd = mode === "dropperFans" ? fanEnd : mode === "chatterSales" ? saleEnd : end;

      if (whenMs >= matchStart && whenMs < matchEnd) {
        matches.push({
          start,
          end,
          fanStart,
          fanEnd,
          saleEnd,
          label: formatSlotLabel(slot),
        });
      }
    }
  }
  return matches;
}

function shiftWindow(
  when: Date,
  slots: ScheduleSlot[],
  timeZone: string,
  mode: "default" | "dropperFans" | "chatterSales" = "default",
): ShiftOccurrenceWindow | null {
  return matchingShiftWindows(when, slots, timeZone, mode)[0] ?? null;
}

function formatSlotLabel(slot: ScheduleSlot): string {
  const start = formatClockMinutes(slot.start);
  const end = formatClockMinutes(slot.end);
  return shiftLabel(start, end) ?? `${start} – ${end}`;
}

function summarizeSlots(slots: ScheduleSlot[]): string {
  if (slots.length === 0) return "Sin horario";
  const unique = [...new Set(slots.map((slot) => formatSlotLabel(slot)))];
  return unique.join(" · ");
}

function formatClockMinutes(totalMinutes: number): string {
  const hour = Math.floor(totalMinutes / 60) % 24;
  const minute = totalMinutes % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function atMinutes(parts: ZonedParts, minutes: number, timeZone: string): Date {
  return zonedDate(parts.year, parts.month, parts.day, Math.floor(minutes / 60), minutes % 60, 0, timeZone);
}

function minutesOf(value: string): number {
  const [hour, minute] = value.slice(0, 5).split(":").map(Number);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return 0;
  return hour * 60 + minute;
}

async function listDropperActivity(range: ReportWindow, timeZone: string): Promise<ActivityEvent[]> {
  const minDropper = dropperMinDate(timeZone);
  const { from, to } = resolveWindow(range, timeZone);
  if (new Date(to).getTime() <= minDropper.getTime()) return [];
  const rawBuffered = from ? new Date(new Date(from).getTime() - 24 * 3_600_000).toISOString() : null;
  const bufferedFrom = clampMinIso(rawBuffered, minDropper);

  const pubQuery = supabase
    .from("publications")
    .select("model_id,created_at,author_user_id")
    .gte("created_at", bufferedFrom)
    .lt("created_at", to)
    .order("created_at", { ascending: false })
    .limit(5000);

  const fanQuery = supabase
    .from("fan_arrivals")
    .select("model_id,arrived_at")
    .gte("arrived_at", bufferedFrom)
    .lt("arrived_at", to)
    .order("arrived_at", { ascending: false })
    .limit(5000);

  const [pubRes, fanRes] = await Promise.all([pubQuery, fanQuery]);
  const events: ActivityEvent[] = [];

  if (!pubRes.error) {
    for (const row of pubRes.data ?? []) {
      events.push({
        kind: "post",
        at: row.created_at as string,
        authorUserId: (row.author_user_id as string | null) ?? null,
        modelId: row.model_id as string,
      });
    }
  }
  if (!fanRes.error) {
    for (const row of fanRes.data ?? []) {
      events.push({
        kind: "fan",
        at: row.arrived_at as string,
        authorUserId: null,
        modelId: row.model_id as string,
      });
    }
  }
  return events;
}

async function listDropperShifts(
  ids: string[],
  range: ReportWindow,
  timeZone: string,
): Promise<DropperShiftRow[]> {
  if (ids.length === 0) return [];
  const minDropper = dropperMinDate(timeZone);
  const { from, to } = resolveWindow(range, timeZone);
  if (new Date(to).getTime() <= minDropper.getTime()) return [];
  const effectiveFrom = clampMinIso(from, minDropper);
  const query = supabase
    .from("shifts")
    .select("id,user_id,clock_in,clock_out,status")
    .in("user_id", ids)
    .gte("clock_in", effectiveFrom)
    .lt("clock_in", to)
    .order("clock_in", { ascending: false });
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).map((row) => ({
    id: row.id as string,
    userId: row.user_id as string,
    clockIn: row.clock_in as string,
    clockOut: (row.clock_out as string | null) ?? null,
    status: row.status === "completed" ? "completed" : "active",
  }));
}

async function listRemoteDropperShiftRecords(
  ids: string[],
  range: ReportWindow,
  timeZone: string,
): Promise<DropperShiftRecord[]> {
  if (ids.length === 0) return [];
  try {
    const minDropper = dropperMinDate(timeZone);
    const { from, to } = resolveWindow(range, timeZone);
    if (new Date(to).getTime() <= minDropper.getTime()) return [];
    const effectiveFrom = clampMinIso(from, minDropper);
    const query = supabase
      .from("dropper_shift_reports")
      .select(
        "id,shift_id,dropper_user_id,model_id,shift_start,shift_end,schedule_label,status,publications_count,subscriptions_count,updated_at,models(name,handle),profiles(full_name,username)",
      )
      .in("dropper_user_id", ids)
      .gte("shift_start", effectiveFrom)
      .lt("shift_start", to)
      .order("shift_start", { ascending: false });
    const { data, error } = await query;
    if (error || !data) return [];
    return data.map((row) => {
      const modelRel = firstRel<{ name?: string; handle?: string }>(row.models);
      const profileRel = relation(row.profiles);
      const modelId = String(row.model_id ?? "");
      return {
        id: `${row.shift_id as string}:${modelId || "unassigned"}`,
        shiftId: row.shift_id as string,
        dropperUserId: row.dropper_user_id as string,
        dropperName: displayName(profileRel?.full_name, profileRel?.username),
        modelId,
        accountName: String(modelRel?.name || modelRel?.handle || "Cuenta").trim() || "Cuenta",
        shiftStart: row.shift_start as string,
        shiftEnd: (row.shift_end as string | null) ?? null,
        scheduleLabel: String(row.schedule_label ?? ""),
        status: row.status === "completed" ? "completed" : "active",
        publicationsCount: Number(row.publications_count ?? 0),
        subscriptionsCount: Number(row.subscriptions_count ?? 0),
        updatedAt: (row.updated_at as string | undefined) ?? undefined,
      };
    });
  } catch {
    return [];
  }
}

async function listDismissedDropperShifts(ids: string[]): Promise<LocalDismissedShift[]> {
  const local = readLocalDismissedShifts().filter((item) => ids.includes(item.dropperUserId));
  if (ids.length === 0) return local;
  try {
    const { data, error } = await supabase
      .from("dismissed_dropper_shifts")
      .select("dropper_user_id,shift_key,window_start,window_end")
      .in("dropper_user_id", ids);
    if (error || !data) return local;
    const byKey = new Map<string, LocalDismissedShift>();
    for (const item of local) {
      byKey.set(`${item.dropperUserId}:${item.shiftKey}`, item);
    }
    for (const row of data) {
      const dropperUserId = String(row.dropper_user_id ?? "");
      const shiftKey = String(row.shift_key ?? "");
      if (!dropperUserId || !shiftKey) continue;
      byKey.set(`${dropperUserId}:${shiftKey}`, {
        dropperUserId,
        shiftKey,
        windowStart: (row.window_start as string | null) ?? null,
        windowEnd: (row.window_end as string | null) ?? null,
      });
    }
    return [...byKey.values()];
  } catch {
    return local;
  }
}

function shiftFingerprint(item: {
  status: string;
  publicationsCount: number;
  subscriptionsCount: number;
  shiftEnd: string | null;
  scheduleLabel: string;
}): string {
  return `${item.status}|${item.publicationsCount}|${item.subscriptionsCount}|${item.shiftEnd ?? ""}|${item.scheduleLabel}`;
}

/**
 * Only upserts shift records whose counts, status, or end time actually differ from Supabase,
 * eliminating redundant writes and Realtime feedback loops.
 */
async function persistDropperShiftEntriesIfChanged(
  entries: DropperShiftEntry[],
  storedRemote: DropperShiftRecord[],
): Promise<void> {
  const remoteByKey = new Map<string, string>();
  for (const stored of storedRemote) {
    if (!stored.modelId) continue;
    const key = `${stored.shiftId}:${stored.modelId}`;
    const fp = shiftFingerprint(stored);
    remoteByKey.set(key, fp);
    lastSavedShiftFingerprints.set(key, fp);
  }

  const changedEntries = entries.filter((entry) => {
    if (!entry.isActualShift || !entry.modelId) return false;
    const key = `${entry.shiftId}:${entry.modelId}`;
    const nextFp = shiftFingerprint(entry);
    const knownFp = remoteByKey.get(key) ?? lastSavedShiftFingerprints.get(key);
    return knownFp !== nextFp;
  });

  if (changedEntries.length === 0) return;

  const nowIso = new Date().toISOString();
  const remoteRows = changedEntries.map((entry) => ({
    shift_id: entry.shiftId,
    dropper_user_id: entry.dropperUserId,
    model_id: entry.modelId,
    shift_start: entry.shiftStart,
    shift_end: entry.shiftEnd,
    schedule_label: entry.scheduleLabel,
    status: entry.status,
    publications_count: entry.publicationsCount,
    subscriptions_count: entry.subscriptionsCount,
    updated_at: nowIso,
  }));

  try {
    const { error } = await supabase
      .from("dropper_shift_reports")
      .upsert(remoteRows, { onConflict: "shift_id,model_id" });
    if (!error) {
      for (const entry of changedEntries) {
        lastSavedShiftFingerprints.set(`${entry.shiftId}:${entry.modelId}`, shiftFingerprint(entry));
      }
    }
  } catch {
    // Ignore transient persistence errors.
  }
}

function firstRel<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

async function listAssignedAccounts(ids: string[]): Promise<Map<string, AssignedAccount[]>> {
  const assigned = new Map<string, AssignedAccount[]>();
  if (ids.length === 0) return assigned;
  // Single FK-joined query instead of 2 sequential round-trips!
  const { data: links, error } = await supabase
    .from("model_assignments")
    .select("user_id,model_id,models(id,name,handle)")
    .in("user_id", ids);
  if (error) throw error;
  for (const link of links ?? []) {
    const remote = firstRel<{ id?: string; name?: string; handle?: string }>(link.models);
    const modelId = String(remote?.id || link.model_id || "");
    if (!modelId) continue;
    const userId = link.user_id as string;
    const list = assigned.get(userId) ?? [];
    list.push({
      modelId,
      name: String(remote?.name || remote?.handle || "Cuenta").trim() || "Cuenta",
    });
    assigned.set(userId, list);
  }
  return assigned;
}

async function listDropperReportAccounts(ids: string[]): Promise<Map<string, AssignedAccount[]>> {
  const { data, error } = await supabase.rpc("dropper_report_accounts").in("user_id", ids);
  if (error) throw error;
  const assigned = new Map<string, AssignedAccount[]>();
  for (const row of data ?? []) {
    const userId = row.user_id as string;
    const accounts = assigned.get(userId) ?? [];
    accounts.push({ modelId: row.model_id as string, name: row.account_name as string });
    assigned.set(userId, accounts);
  }
  return assigned;
}

async function listScheduleSlots(ids: string[], role?: ShiftRole): Promise<Map<string, ScheduleSlot[]>> {
  const slots = new Map<string, ScheduleSlot[]>();
  if (ids.length === 0) return slots;
  const [{ data, error }, templatesResult] = await Promise.all([
    supabase
      .from("schedules")
      .select("user_id,day_of_week,start_time,end_time")
      .in("user_id", ids),
    role ? listShiftTemplates() : Promise.resolve(null),
  ]);
  if (error) throw error;
  const templates = templatesResult?.templates ?? [];
  for (const row of data ?? []) {
    const id = row.user_id as string;
    const startStr = normalizeShiftTime(String(row.start_time));
    const endStr = normalizeShiftTime(String(row.end_time));
    const matched = role
      ? templates.find((item) => item.role === role && item.start === startStr && item.end === endStr)
      : undefined;
    const list = slots.get(id) ?? [];
    list.push({
      day: Number(row.day_of_week),
      start: minutesOf(String(row.start_time)),
      end: minutesOf(String(row.end_time)),
      ...(matched
        ? {
          graceBeforeMinutes: role === "chatter" ? 0 : matched.graceBeforeMinutes,
          graceAfterMinutes: matched.graceAfterMinutes,
        }
        : {}),
    });
    slots.set(id, list);
  }
  return slots;
}

async function listActiveChatters(): Promise<{ id: string; name: string }[]> {
  return listActiveByRole("chatter");
}

async function listActiveByRole(role: "chatter" | "dropper"): Promise<{ id: string; name: string }[]> {
  const { data, error } = await supabase
    .from("profiles")
    .select("id,full_name,username")
    .eq("role", role)
    .eq("is_active", true);
  if (error) throw error;
  return (data ?? []).map((row) => ({
    id: row.id as string,
    name: displayName(row.full_name as string | null, row.username as string | null),
  }));
}

type ReportWindow = ReportRangeId | { from: string | null; to: string };

function resolveWindow(range: ReportWindow, timeZone: string): { from: string | null; to: string } {
  return typeof range === "string" ? queryWindow(range, timeZone) : range;
}

async function listAccessibleModelNames(): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    const { data, error } = await supabase.from("models").select("id,name,handle");
    if (error || !data) return names;
    for (const row of data) {
      const id = String(row.id ?? "").trim();
      if (!id) continue;
      const label = String(row.name || row.handle || "Cuenta").trim() || "Cuenta";
      names.set(id, label);
    }
  } catch {
    // Ignore transient errors and fall back to assigned accounts.
  }
  return names;
}

async function listChatterSales(
  range: ReportWindow,
  timeZone: string,
  onlyEmployeeId: string | null,
): Promise<SalePoint[]> {
  const minChatter = chatterMinDate(timeZone);
  const { from, to } = resolveWindow(range, timeZone);
  const effectiveFrom = clampMinIso(from, minChatter);
  if (new Date(effectiveFrom).getTime() >= new Date(to).getTime()) return [];
  const pageSize = 1000;
  const rows: SalePoint[] = [];
  for (let page = 0; page < 50; page += 1) {
    let query = supabase
      .from("sales")
      .select(
        "id,model_id,employee_id,fan_platform_id,category,source_id,amount_gross,amount_net,recorded_at,profiles(full_name,username,role),models(name,handle)",
      )
      .in("category", ["ppv", "message", "tip"])
      .gte("recorded_at", effectiveFrom)
      .lt("recorded_at", to)
      .order("recorded_at", { ascending: true })
      .order("id", { ascending: true })
      .range(page * pageSize, page * pageSize + pageSize - 1);
    if (onlyEmployeeId) query = query.eq("employee_id", onlyEmployeeId);
    const { data, error } = await query;
    if (error) throw error;
    const batch = data ?? [];
    for (const row of batch) {
      if (!row.employee_id) continue;
      const gross = Number(row.amount_gross);
      if (!Number.isFinite(gross) || gross <= 0) continue;
      const profile = relation(row.profiles);
      const modelRel = firstRel<{ name?: string; handle?: string }>(row.models);
      const resolvedModelName = String(modelRel?.name || modelRel?.handle || "").trim() || undefined;
      rows.push({
        employeeId: row.employee_id as string,
        name: displayName(profile?.full_name, profile?.username),
        role: profile?.role ?? null,
        gross,
        net: Number(row.amount_net),
        at: row.recorded_at as string,
        modelId: (row.model_id as string | null) ?? undefined,
        modelName: resolvedModelName,
        fanId: normalizeFanId(row.fan_platform_id as string | null),
        category: normalizeSaleCategory(String(row.category ?? "")),
        sourceId: (row.source_id as string | null) ?? null,
      });
    }
    if (batch.length < pageSize) return rows;
  }
  throw new Error("Hay demasiadas ventas para sumarlas en una sola consulta");
}

async function listChatterShifts(
  ids: string[],
  range: ReportWindow,
  timeZone: string,
): Promise<DropperShiftRow[]> {
  if (ids.length === 0) return [];
  const minCaracas = chatterMinDate(DEFAULT_TIME_ZONE);
  const minLocal = chatterMinDate(timeZone);
  const minStart = new Date(Math.min(minCaracas.getTime(), minLocal.getTime()));
  const { from, to } = resolveWindow(range, timeZone);
  if (new Date(to).getTime() <= minStart.getTime()) return [];
  const bufferedFrom = from
    ? clampMinIso(new Date(new Date(from).getTime() - 24 * 3_600_000).toISOString(), minStart)
    : minStart.toISOString();
  const { data, error } = await supabase
    .from("shifts")
    .select("id,user_id,clock_in,clock_out,status,total_minutes")
    .in("user_id", ids)
    .gte("clock_in", minStart.toISOString())
    .lt("clock_in", to)
    .or(`clock_out.gte.${bufferedFrom},status.eq.active,clock_in.gte.${bufferedFrom}`)
    .order("clock_in", { ascending: false });
  if (error) return [];
  return (data ?? []).map((row) => ({
    id: row.id as string,
    userId: row.user_id as string,
    clockIn: row.clock_in as string,
    clockOut: (row.clock_out as string | null) ?? null,
    status: row.status === "completed" ? "completed" : "active",
    totalMinutes: typeof row.total_minutes === "number" ? row.total_minutes : null,
  }));
}

async function listModelSaleTransactions(
  range: ReportWindow,
  timeZone: string,
): Promise<ModelSaleTxRow[]> {
  const minChatter = chatterMinDate(timeZone);
  const { from, to } = resolveWindow(range, timeZone);
  const effectiveFrom = clampMinIso(from, minChatter);
  if (new Date(effectiveFrom).getTime() >= new Date(to).getTime()) return [];
  const pageSize = 1000;
  const rows: ModelSaleTxRow[] = [];
  for (let page = 0; page < 50; page += 1) {
    const { data, error } = await supabase
      .from("model_transactions")
      .select("id,model_id,of_transaction_id,of_fan_id,type,gross_amount,net_amount,created_at")
      .in("type", ["message", "tip"])
      .not("of_transaction_id", "like", "chart:%")
      .neq("created_at", "1970-01-01T00:00:00Z")
      .gte("created_at", effectiveFrom)
      .lt("created_at", to)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(page * pageSize, page * pageSize + pageSize - 1);
    if (error) return rows;
    const batch = data ?? [];
    for (const row of batch) {
      const txId = String(row.of_transaction_id ?? "").trim();
      if (!txId || txId.startsWith("chart:")) continue;
      const type = String(row.type ?? "").toLowerCase();
      if (type !== "message" && type !== "tip") continue;
      const gross = Number(row.gross_amount ?? 0);
      const net = Number(row.net_amount ?? 0);
      if (!Number.isFinite(gross) || gross <= 0) continue;
      rows.push({
        modelId: String(row.model_id ?? ""),
        txId,
        fanId: normalizeFanId(row.of_fan_id as string | null),
        category: type === "message" ? "ppv" : "tip",
        gross,
        net: Number.isFinite(net) && net > 0 ? net : roundMoney(gross * 0.8),
        at: String(row.created_at ?? ""),
      });
    }
    if (batch.length < pageSize) break;
  }
  return rows;
}

function normalizeFanId(value: string | null | undefined): string {
  return String(value ?? "").trim().replace(/^[uU]/, "");
}

function normalizeSaleCategory(value: string | undefined): string {
  if (!value) return "";
  const lower = value.toLowerCase();
  return lower === "message" ? "ppv" : lower;
}

function chatterAllowedAt(
  atMs: number,
  slots: ScheduleSlot[],
  shifts: DropperShiftRow[],
  timeZone: string,
  nowMs: number,
): { allowed: boolean; inClockSpan: boolean } {
  const minCaracasMs = chatterMinDate(DEFAULT_TIME_ZONE).getTime();
  const minLocalMs = chatterMinDate(timeZone).getTime();
  if (!Number.isFinite(atMs) || atMs < minCaracasMs || atMs < minLocalMs) {
    return { allowed: false, inClockSpan: false };
  }

  let inClockSpan = false;
  for (const shift of shifts) {
    const startMs = new Date(shift.clockIn).getTime();
    if (!Number.isFinite(startMs) || startMs < minCaracasMs) continue;
    const endMs = shift.clockOut ? new Date(shift.clockOut).getTime() : nowMs;
    if (atMs >= startMs - 60_000 && atMs <= (Number.isFinite(endMs) ? endMs : nowMs) + 60_000) {
      inClockSpan = true;
    }
  }

  if (slots.length === 0) {
    return { allowed: inClockSpan, inClockSpan };
  }

  const windows = matchingShiftWindows(new Date(atMs), slots, timeZone, "chatterSales");
  if (windows.length === 0) {
    return { allowed: false, inClockSpan };
  }

  // Same scheduled occurrence as a real check-in. Checking all matching windows
  // ensures a sale during Shift A's grace period still matches Shift A even if
  // Shift B begins immediately when Shift A ends.
  const allowed = shifts.some((shift) => {
    const startMs = new Date(shift.clockIn).getTime();
    if (!Number.isFinite(startMs) || startMs < minCaracasMs) return false;
    const endRaw = shift.clockOut ? new Date(shift.clockOut).getTime() : nowMs;
    const shiftWin = findShiftScheduleWindow(startMs, Number.isFinite(endRaw) ? endRaw : nowMs, slots, timeZone);
    return shiftWin !== null && windows.some((win) => shiftWin.start === win.start);
  });
  return { allowed, inClockSpan };
}

function dedupeChatterSales(sales: SalePoint[]): SalePoint[] {
  const sorted = [...sales].sort(
    (a, b) => new Date(a.at).getTime() - new Date(b.at).getTime(),
  );
  const seenSourceIds = new Set<string>();
  const kept: {
    sale: SalePoint;
    ms: number;
    gross: number;
    category: string;
    fanId: string;
  }[] = [];

  for (const sale of sorted) {
    if (sale.role !== "chatter") continue;
    const category = normalizeSaleCategory(sale.category);
    if (category !== "ppv" && category !== "tip") continue;
    const gross = roundMoney(sale.gross);
    if (!Number.isFinite(gross) || gross <= 0) continue;
    const ms = new Date(sale.at).getTime();
    if (!Number.isFinite(ms)) continue;

    const cleanSource = sale.sourceId?.trim() || "";
    if (cleanSource && seenSourceIds.has(cleanSource)) {
      continue;
    }

    const fanId = normalizeFanId(sale.fanId);
    const windowMs = category === "ppv" ? 5 * 60_000 : 2 * 60_000;
    const duplicate = kept.find((prev) => {
      if ((prev.sale.modelId ?? "") !== (sale.modelId ?? "")) return false;
      if (prev.category !== category) return false;
      if (Math.abs(prev.gross - gross) > 0.01) return false;
      if (fanId && prev.fanId && fanId !== prev.fanId) return false;
      return Math.abs(ms - prev.ms) < windowMs;
    });
    if (duplicate) {
      if (!duplicate.fanId && fanId) {
        duplicate.fanId = fanId;
        duplicate.sale = { ...duplicate.sale, fanId };
      }
      if (!duplicate.sale.modelName && sale.modelName) {
        duplicate.sale = { ...duplicate.sale, modelName: sale.modelName };
      }
      if (cleanSource) seenSourceIds.add(cleanSource);
      continue;
    }

    if (cleanSource) seenSourceIds.add(cleanSource);
    kept.push({
      sale: { ...sale, category, fanId },
      ms,
      gross,
      category,
      fanId,
    });
  }

  return kept.map((item) => item.sale);
}

function mergeAttributedModelSales(input: {
  chatters: { id: string; name: string }[];
  recordedSales: SalePoint[];
  modelSaleTx: ModelSaleTxRow[];
  slotsByChatter: Map<string, ScheduleSlot[]>;
  accountsByChatter: Map<string, AssignedAccount[]>;
  modelNamesById?: Map<string, string>;
  shifts: DropperShiftRow[];
  timeZone: string;
}): SalePoint[] {
  const nowMs = Date.now();
  const shiftsByChatter = new Map<string, DropperShiftRow[]>();
  for (const shift of input.shifts) {
    const list = shiftsByChatter.get(shift.userId) ?? [];
    list.push(shift);
    shiftsByChatter.set(shift.userId, list);
  }

  const allowedRecorded = input.recordedSales.filter((sale) => {
    if (sale.role !== "chatter") return false;
    const cat = normalizeSaleCategory(sale.category);
    if (cat !== "ppv" && cat !== "tip") return false;
    return chatterAllowedAt(
      new Date(sale.at).getTime(),
      input.slotsByChatter.get(sale.employeeId) ?? [],
      shiftsByChatter.get(sale.employeeId) ?? [],
      input.timeZone,
      nowMs,
    ).allowed;
  });
  const chatterSales = dedupeChatterSales(allowedRecorded);
  if (input.modelSaleTx.length === 0 || input.chatters.length === 0) {
    return chatterSales;
  }

  const chattersByModel = new Map<string, { id: string; name: string }[]>();
  const chatterById = new Map(input.chatters.map((c) => [c.id, c]));
  for (const [chatterId, accounts] of input.accountsByChatter.entries()) {
    const chatter = chatterById.get(chatterId);
    if (!chatter) continue;
    for (const acc of accounts) {
      const list = chattersByModel.get(acc.modelId) ?? [];
      if (!list.some((item) => item.id === chatter.id)) {
        list.push(chatter);
      }
      chattersByModel.set(acc.modelId, list);
    }
  }

  const sourceIdSet = new Set<string>();
  const recordedIndex = chatterSales.map((sale) => {
    if (sale.sourceId) sourceIdSet.add(sale.sourceId);
    return {
      sale,
      ms: new Date(sale.at).getTime(),
      gross: roundMoney(sale.gross),
      category: normalizeSaleCategory(sale.category),
      fanId: normalizeFanId(sale.fanId),
      consumed: false,
    };
  });

  const seenTxIds = new Set<string>();
  const merged: SalePoint[] = [...chatterSales];

  for (const tx of input.modelSaleTx) {
    const cleanTxKey = `${tx.modelId}:${tx.txId}`;
    if (seenTxIds.has(cleanTxKey)) continue;
    seenTxIds.add(cleanTxKey);

    const txMs = new Date(tx.at).getTime();
    if (!Number.isFinite(txMs)) continue;
    const txSourceA = `tx:${tx.modelId}:${tx.txId}`;
    const txSourceB = `sale:${tx.category}:${tx.modelId}:${tx.txId}`;
    if (sourceIdSet.has(txSourceA) || sourceIdSet.has(txSourceB)) {
      continue;
    }

    const txGross = roundMoney(tx.gross);
    let bestMatch: (typeof recordedIndex)[number] | null = null;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const entry of recordedIndex) {
      if (entry.consumed) continue;
      if (entry.sale.modelId && entry.sale.modelId !== tx.modelId) continue;
      if (entry.category && entry.category !== tx.category) continue;
      if (Math.abs(entry.gross - txGross) > 0.01) continue;
      if (tx.fanId && entry.fanId && tx.fanId !== entry.fanId) continue;
      const delta = Math.abs(entry.ms - txMs);
      if (delta <= 10 * 60_000 && delta < bestDelta) {
        bestMatch = entry;
        bestDelta = delta;
      }
    }
    if (bestMatch) {
      bestMatch.consumed = true;
      continue;
    }

    const candidates = chattersByModel.get(tx.modelId) ?? [];
    if (candidates.length === 0) continue;

    let chosen: { id: string; name: string } | null = null;
    let chosenInClockSpan = false;
    for (const chatter of candidates) {
      const check = chatterAllowedAt(
        txMs,
        input.slotsByChatter.get(chatter.id) ?? [],
        shiftsByChatter.get(chatter.id) ?? [],
        input.timeZone,
        nowMs,
      );
      if (!check.allowed) continue;
      if (
        !chosen ||
        (check.inClockSpan && !chosenInClockSpan) ||
        (check.inClockSpan === chosenInClockSpan && chatter.id < chosen.id)
      ) {
        chosen = chatter;
        chosenInClockSpan = check.inClockSpan;
      }
    }

    if (chosen) {
      merged.push({
        employeeId: chosen.id,
        name: chosen.name,
        role: "chatter",
        gross: tx.gross,
        net: tx.net,
        at: tx.at,
        modelId: tx.modelId,
        modelName: input.modelNamesById?.get(tx.modelId),
        fanId: tx.fanId,
        category: tx.category,
        sourceId: txSourceA,
      });
    }
  }

  return dedupeChatterSales(merged);
}

export function queryWindow(range: ReportRangeId, timeZone: string, now = new Date()): { from: string | null; to: string } {
  const opToday = operationalDayParts(now, timeZone);
  const nextShiftDay = addShiftDays(opToday, 1, timeZone).toISOString();
  const todayShiftStart = shiftDayStart(opToday, timeZone).toISOString();
  if (range === "all") return { from: null, to: nextShiftDay };
  if (range === "today") {
    return { from: todayShiftStart, to: nextShiftDay };
  }
  if (range === "yesterday") {
    return { from: addShiftDays(opToday, -1, timeZone).toISOString(), to: todayShiftStart };
  }
  if (range === "week") {
    return { from: addShiftDays(opToday, -daysSinceMonday(opToday), timeZone).toISOString(), to: nextShiftDay };
  }
  if (range === "month") {
    return { from: shiftDayStart({ year: opToday.year, month: opToday.month, day: 1 }, timeZone).toISOString(), to: nextShiftDay };
  }
  if (range === "year") {
    return {
      from: shiftDayStart({ year: opToday.year, month: 1, day: 1 }, timeZone).toISOString(),
      to: shiftDayStart({ year: opToday.year + 1, month: 1, day: 1 }, timeZone).toISOString(),
    };
  }
  const start = addShiftDays(opToday, -89, timeZone);
  return { from: start.toISOString(), to: nextShiftDay };
}

function daysSinceMonday(parts: ZonedParts): number {
  return (new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay() + 6) % 7;
}

function previousQueryWindow(range: ReportRangeId, timeZone: string, now = new Date()): { from: string; to: string } | null {
  if (range === "all") return null;
  const opToday = operationalDayParts(now, timeZone);
  if (range === "yesterday") {
    const start = addShiftDays(opToday, -2, timeZone);
    const end = addShiftDays(opToday, -1, timeZone);
    return { from: start.toISOString(), to: end.toISOString() };
  }
  if (range === "week") {
    const monday = -daysSinceMonday(opToday);
    const start = addShiftDays(opToday, monday - 7, timeZone);
    const end = addShiftDays(opToday, monday, timeZone);
    return { from: start.toISOString(), to: end.toISOString() };
  }
  if (range === "today") {
    const start = addShiftDays(opToday, -1, timeZone);
    const end = shiftDayStart(opToday, timeZone);
    return { from: start.toISOString(), to: end.toISOString() };
  }
  if (range === "month") {
    const prevYear = opToday.month === 1 ? opToday.year - 1 : opToday.year;
    const prevMonth = opToday.month === 1 ? 12 : opToday.month - 1;
    const start = shiftDayStart({ year: prevYear, month: prevMonth, day: 1 }, timeZone);
    const end = shiftDayStart({ year: opToday.year, month: opToday.month, day: 1 }, timeZone);
    return { from: start.toISOString(), to: end.toISOString() };
  }
  if (range === "year") {
    const start = shiftDayStart({ year: opToday.year - 1, month: 1, day: 1 }, timeZone);
    const end = shiftDayStart({ year: opToday.year, month: 1, day: 1 }, timeZone);
    return { from: start.toISOString(), to: end.toISOString() };
  }
  const start = addShiftDays(opToday, -179, timeZone);
  const end = addShiftDays(opToday, -89, timeZone);
  return { from: start.toISOString(), to: end.toISOString() };
}

type BucketGranularity = "hour" | "day" | "month";

function resolveBucketGranularity(
  range: ReportRangeId,
  timestamps: string[],
  timeZone: string,
): BucketGranularity {
  if (range === "today" || range === "yesterday") return "hour";
  if (range === "month" || range === "week") return "day";
  if (range === "days90" || range === "year") return "month";

  // For "all", pick a granularity that matches the actual span of data so charts never collapse into a single dot.
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  const distinctDays = new Set<string>();
  for (const iso of timestamps) {
    const date = new Date(iso);
    const ms = date.getTime();
    if (!Number.isFinite(ms)) continue;
    if (ms < minMs) minMs = ms;
    if (ms > maxMs) maxMs = ms;
    distinctDays.add(dayKeyFromParts(operationalDayParts(date, timeZone)));
  }
  if (!Number.isFinite(minMs)) return "month";
  const spanHours = (maxMs - minMs) / 3_600_000;
  if (distinctDays.size <= 1 || spanHours <= 36) return "hour";
  if (spanHours <= 60 * 24) return "day";
  return "month";
}

function collectBuckets(
  range: ReportRangeId,
  saleKeys: string[],
  timeZone: string,
  granularity?: BucketGranularity,
  now = new Date(),
  firstCheckInMs: number | null = null,
): Bucket[] {
  const effective: BucketGranularity =
    granularity ??
    (range === "today" || range === "yesterday" ? "hour" : range === "month" || range === "week" ? "day" : "month");
  const keys = new Set(baseKeys(range, timeZone, effective, now, firstCheckInMs));
  for (const key of saleKeys) keys.add(key);
  const filled = fillBucketGaps([...keys].sort(), effective, timeZone);
  const withYear = new Set(filled.map((key) => key.slice(0, 4))).size > 1;
  return filled.map((key) => ({ key, label: labelForKey(key, withYear) }));
}

function fillBucketGaps(sorted: string[], granularity: BucketGranularity, timeZone: string): string[] {
  if (sorted.length === 0) return [];
  if (granularity === "hour") {
    const startMs = parseHourKeyMs(sorted[0], timeZone);
    const endMs = parseHourKeyMs(sorted[sorted.length - 1], timeZone);
    if (startMs === null || endMs === null) return sorted;
    const minEndMs = Math.max(endMs, startMs + 3_600_000);
    const result: string[] = [];
    const seen = new Set<string>();
    for (let ms = startMs, guard = 0; ms <= minEndMs && guard < 72; ms += 3_600_000, guard += 1) {
      const key = hourKeyFromParts(zonedParts(new Date(ms), timeZone));
      if (!seen.has(key)) {
        seen.add(key);
        result.push(key);
      }
    }
    return result;
  }
  if (granularity === "day") {
    const [sy, sm, sd] = sorted[0].split("-").map(Number);
    const [ey, em, ed] = sorted[sorted.length - 1].split("-").map(Number);
    if (!sy || !sm || !sd || !ey || !em || !ed) return sorted;
    const startParts: ZonedParts = { year: sy, month: sm, day: sd, hour: 0, minute: 0, second: 0 };
    const endKey = sorted[sorted.length - 1];
    const result: string[] = [];
    for (let offset = 0; offset < 90; offset += 1) {
      const next = zonedParts(addZonedDays(startParts, offset, timeZone), timeZone);
      const key = dayKeyFromParts(next);
      result.push(key);
      if (key >= endKey) break;
    }
    return result;
  }
  const [sy, sm] = sorted[0].split("-").map(Number);
  const [ey, em] = sorted[sorted.length - 1].split("-").map(Number);
  if (!sy || !sm || !ey || !em) return sorted;
  const result: string[] = [];
  let year = sy;
  let month = sm;
  while ((year < ey || (year === ey && month <= em)) && result.length < 48) {
    result.push(`${year}-${String(month).padStart(2, "0")}`);
    month += 1;
    if (month === 13) {
      month = 1;
      year += 1;
    }
  }
  return result;
}

function parseHourKeyMs(key: string, timeZone: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/.exec(key);
  if (!match) return null;
  return zonedDate(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    0,
    0,
    timeZone,
  ).getTime();
}

function floorToZonedHourMs(ms: number, timeZone: string): number {
  const parts = zonedParts(new Date(ms), timeZone);
  return zonedDate(parts.year, parts.month, parts.day, parts.hour, 0, 0, timeZone).getTime();
}

function buildHourlyShiftKeys(startMs: number, endExclusiveMs: number, timeZone: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (let ms = startMs, guard = 0; ms < endExclusiveMs && guard < 36; ms += 3_600_000, guard += 1) {
    const key = hourKeyFromParts(zonedParts(new Date(ms), timeZone));
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

function baseKeys(
  range: ReportRangeId,
  timeZone: string,
  granularity: BucketGranularity,
  now = new Date(),
  firstCheckInMs: number | null = null,
): string[] {
  const opToday = operationalDayParts(now, timeZone);
  if (range === "all") return [];
  if (range === "yesterday") {
    const shiftStartMs = addShiftDays(opToday, -1, timeZone).getTime();
    const shiftEndMs = shiftDayStart(opToday, timeZone).getTime();
    const startMs =
      firstCheckInMs !== null && firstCheckInMs >= shiftStartMs && firstCheckInMs < shiftEndMs
        ? floorToZonedHourMs(firstCheckInMs, timeZone)
        : shiftStartMs;
    return buildHourlyShiftKeys(startMs, shiftEndMs, timeZone);
  }
  if (range === "week") {
    const keys: string[] = [];
    const back = daysSinceMonday(opToday);
    for (let offset = -back; offset <= 0; offset += 1) {
      keys.push(dayKeyFromParts(zonedParts(addZonedDays(opToday, offset, timeZone), timeZone)));
    }
    return keys;
  }
  if (range === "today" || granularity === "hour") {
    const shiftStartMs = shiftDayStart(opToday, timeZone).getTime();
    const shiftEndMs = addShiftDays(opToday, 1, timeZone).getTime();
    const startMs =
      firstCheckInMs !== null && firstCheckInMs >= shiftStartMs && firstCheckInMs < shiftEndMs
        ? floorToZonedHourMs(firstCheckInMs, timeZone)
        : shiftStartMs;
    const currentEndExclusive = Math.min(
      shiftEndMs,
      Math.max(floorToZonedHourMs(now.getTime(), timeZone) + 3_600_000, startMs + 2 * 3_600_000),
    );
    return buildHourlyShiftKeys(startMs, currentEndExclusive, timeZone);
  }
  if (range === "month") {
    const keys: string[] = [];
    for (let day = 1; day <= opToday.day && keys.length < 40; day += 1) {
      keys.push(dayKeyFromParts({ ...opToday, day }));
    }
    return keys;
  }
  const keys: string[] = [];
  const startMonth = range === "year" ? 1 : zonedParts(addZonedDays(opToday, -89, timeZone), timeZone).month;
  const startYear = range === "year" ? opToday.year : zonedParts(addZonedDays(opToday, -89, timeZone), timeZone).year;
  let year = startYear;
  let month = startMonth;
  while ((year < opToday.year || (year === opToday.year && month <= opToday.month)) && keys.length < 48) {
    keys.push(`${year}-${String(month).padStart(2, "0")}`);
    month += 1;
    if (month === 13) {
      month = 1;
      year += 1;
    }
  }
  return keys;
}

function bucketKeyFor(granularity: BucketGranularity, iso: string, timeZone: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  if (granularity === "hour") return hourKeyFromParts(zonedParts(date, timeZone));
  const opParts = operationalDayParts(date, timeZone);
  if (granularity === "day") return dayKeyFromParts(opParts);
  return `${opParts.year}-${String(opParts.month).padStart(2, "0")}`;
}

function hourKeyFromParts(parts: ZonedParts): string {
  return `${dayKeyFromParts(parts)}T${String(parts.hour).padStart(2, "0")}`;
}

function dayKeyFromParts(parts: ZonedParts): string {
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function labelForKey(key: string, withYear: boolean): string {
  const hourMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/.exec(key);
  if (hourMatch) {
    const hour = Number(hourMatch[4]);
    if (hour === 0) return "12 a.m.";
    if (hour < 12) return `${hour} a.m.`;
    if (hour === 12) return "12 p.m.";
    return `${hour - 12} p.m.`;
  }
  const [year, month, day] = key.split("-").map(Number);
  const date = new Date(year, (month || 1) - 1, day || 1);
  if (day) return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(date);
  const name = new Intl.DateTimeFormat("en-US", { month: "short" }).format(date);
  return withYear ? `${name} ${year}` : name;
}

function displayName(fullName: string | null | undefined, username: string | null | undefined): string {
  const name = fullName?.trim();
  if (name) return name;
  const handle = username?.trim();
  return handle || "Sin nombre";
}

function relation(
  value: { full_name?: string | null; username?: string | null; role?: string | null } | { full_name?: string | null; username?: string | null; role?: string | null }[] | null,
): { full_name?: string | null; username?: string | null; role?: string | null } | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value;
}
