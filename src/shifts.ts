import { addZonedDays, DEFAULT_TIME_ZONE, zonedDate, zonedParts } from "./reports/timeZone";
import { WEEKDAYS, type ScheduleDay } from "./types";

export const SHIFT_NAMES = ["Diurno", "Tarde", "Noche"] as const;
export type ShiftName = (typeof SHIFT_NAMES)[number];

export type ShiftRole = "chatter" | "dropper";

export const MAX_GRACE_MINUTES = 720;

export type ShiftPreset = {
  id?: string;
  role?: ShiftRole;
  name?: ShiftName | "";
  start: string;
  end: string;
  label: string;
  group: "Droppers" | "Chatters";
  graceBeforeMinutes?: number;
  graceAfterMinutes?: number;
};

export type ShiftTemplate = {
  id: string;
  role: ShiftRole;
  name: ShiftName;
  start: string;
  end: string;
  label: string;
  group: "Droppers" | "Chatters";
  graceBeforeMinutes: number;
  graceAfterMinutes: number;
};

export const DROPPER_SHIFTS: ShiftPreset[] = [
  { name: "Diurno", start: "09:00", end: "18:00", label: "9:00 a. m. – 6:00 p. m.", group: "Droppers", graceBeforeMinutes: 0, graceAfterMinutes: 0 },
  { name: "Noche", start: "18:00", end: "02:00", label: "6:00 p. m. – 2:00 a. m.", group: "Droppers", graceBeforeMinutes: 0, graceAfterMinutes: 120 },
];

export const CHATTER_SHIFTS: ShiftPreset[] = [
  { name: "Diurno", start: "08:00", end: "14:00", label: "8:00 a. m. – 2:00 p. m.", group: "Chatters", graceBeforeMinutes: 0, graceAfterMinutes: 0 },
  { name: "Tarde", start: "14:00", end: "21:00", label: "2:00 p. m. – 9:00 p. m.", group: "Chatters", graceBeforeMinutes: 0, graceAfterMinutes: 0 },
  { name: "Noche", start: "21:00", end: "04:00", label: "9:00 p. m. – 4:00 a. m.", group: "Chatters", graceBeforeMinutes: 0, graceAfterMinutes: 60 },
];

const PRESETS = [...DROPPER_SHIFTS, ...CHATTER_SHIFTS];
const WEEK_MINUTES = 7 * 1440;
const HH_MM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function shiftGroupForRole(role: ShiftRole): "Droppers" | "Chatters" {
  return role === "dropper" ? "Droppers" : "Chatters";
}

export function normalizeShiftTime(value: string): string {
  const match = /^(\d{1,2}):(\d{2})/.exec(value.trim());
  if (!match) return "";
  const candidate = `${match[1].padStart(2, "0")}:${match[2]}`;
  return HH_MM_PATTERN.test(candidate) ? candidate : "";
}

export function formatShiftTime12h(value: string): string {
  const normalized = normalizeShiftTime(value);
  if (!normalized) return value;
  const [hourStr, minuteStr] = normalized.split(":");
  const hour24 = Number(hourStr);
  const suffix = hour24 < 12 ? "a. m." : "p. m.";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${minuteStr} ${suffix}`;
}

export function formatShiftRangeLabel(start: string, end: string): string {
  return `${formatShiftTime12h(start)} – ${formatShiftTime12h(end)}`;
}

export function shiftDurationMinutes(start: string, end: string): number | null {
  const startMin = parseHhMmMinutes(start);
  const endMin = parseHhMmMinutes(end);
  if (startMin == null || endMin == null || startMin === endMin) return null;
  return endMin > startMin ? endMin - startMin : endMin + 1440 - startMin;
}

export function formatShiftDuration(start: string, end: string): string {
  const total = shiftDurationMinutes(start, end);
  if (total == null) return "";
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours === 0) return `${minutes} min`;
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

export function isShiftName(value: string): value is ShiftName {
  return (SHIFT_NAMES as readonly string[]).includes(value);
}

export function normalizeShiftName(value: string | null | undefined): ShiftName | null {
  const clean = (value ?? "").trim().toLowerCase();
  if (clean === "diurno") return "Diurno";
  if (clean === "tarde") return "Tarde";
  if (clean === "noche") return "Noche";
  return null;
}

export function inferShiftName(start: string, end: string): ShiftName {
  const startMin = parseHhMmMinutes(start);
  const endMin = parseHhMmMinutes(end);
  if (startMin != null && endMin != null && endMin < startMin) return "Noche";
  if (startMin == null) return "Diurno";
  if (startMin >= 18 * 60 || startMin < 5 * 60) return "Noche";
  if (startMin >= 12 * 60) return "Tarde";
  return "Diurno";
}

export function formatGraceMinutes(minutes: number): string {
  const value = Math.max(0, Math.round(Number.isFinite(minutes) ? minutes : 0));
  if (value === 0) return "0 min";
  const hours = Math.floor(value / 60);
  const rest = value % 60;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

export function formatShiftGraceSummary(
  role: ShiftRole,
  graceBeforeMinutes: number,
  graceAfterMinutes: number,
): string {
  const parts: string[] = [];
  if (role === "dropper" && graceBeforeMinutes > 0) {
    parts.push(`Antes: ${formatGraceMinutes(graceBeforeMinutes)}`);
  }
  if (graceAfterMinutes > 0) {
    parts.push(`Después: ${formatGraceMinutes(graceAfterMinutes)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "Sin gracia";
}

export function shiftClockAtOffset(time: string, offsetMinutes: number): string {
  const base = parseHhMmMinutes(time);
  if (base == null) return time;
  const wrapped = ((base + Math.round(offsetMinutes)) % 1440 + 1440) % 1440;
  const hour = Math.floor(wrapped / 60);
  const minute = wrapped % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export function makeShiftTemplate(input: {
  id: string;
  role: ShiftRole;
  name?: string | null;
  start: string;
  end: string;
  graceBeforeMinutes?: number | null;
  graceAfterMinutes?: number | null;
}): ShiftTemplate {
  const start = normalizeShiftTime(input.start);
  const end = normalizeShiftTime(input.end);
  const name = normalizeShiftName(input.name) ?? inferShiftName(start, end);
  const rawBefore = Number(input.graceBeforeMinutes ?? 0);
  const rawAfter = Number(input.graceAfterMinutes ?? 0);
  const clampGrace = (value: number) =>
    Number.isFinite(value) ? Math.min(MAX_GRACE_MINUTES, Math.max(0, Math.round(value))) : 0;
  return {
    id: input.id,
    role: input.role,
    name,
    start,
    end,
    label: formatShiftRangeLabel(start, end),
    group: shiftGroupForRole(input.role),
    graceBeforeMinutes: input.role === "chatter" ? 0 : clampGrace(rawBefore),
    graceAfterMinutes: clampGrace(rawAfter),
  };
}

export function sortShiftTemplates(templates: ShiftTemplate[]): ShiftTemplate[] {
  const roleRank = (role: ShiftRole) => (role === "chatter" ? 0 : 1);
  const nameRank = (name: ShiftName) => SHIFT_NAMES.indexOf(name);
  return [...templates].sort((a, b) => {
    const byRole = roleRank(a.role) - roleRank(b.role);
    if (byRole !== 0) return byRole;
    const byName = nameRank(a.name) - nameRank(b.name);
    if (byName !== 0) return byName;
    const startA = parseHhMmMinutes(a.start) ?? 0;
    const startB = parseHhMmMinutes(b.start) ?? 0;
    if (startA !== startB) return startA - startB;
    const endA = parseHhMmMinutes(a.end) ?? 0;
    const endB = parseHhMmMinutes(b.end) ?? 0;
    return endA - endB;
  });
}

export function defaultShiftTemplates(): ShiftTemplate[] {
  return sortShiftTemplates([
    ...DROPPER_SHIFTS.map((shift) => makeShiftTemplate({
      id: `default-dropper-${shift.start.replace(":", "")}-${shift.end.replace(":", "")}`,
      role: "dropper",
      name: shift.name,
      start: shift.start,
      end: shift.end,
      graceBeforeMinutes: shift.graceBeforeMinutes ?? 0,
      graceAfterMinutes: shift.graceAfterMinutes ?? 0,
    })),
    ...CHATTER_SHIFTS.map((shift) => makeShiftTemplate({
      id: `default-chatter-${shift.start.replace(":", "")}-${shift.end.replace(":", "")}`,
      role: "chatter",
      name: shift.name,
      start: shift.start,
      end: shift.end,
      graceBeforeMinutes: 0,
      graceAfterMinutes: shift.graceAfterMinutes ?? 0,
    })),
  ]);
}

export function validateShiftTemplateInput(
  input: {
    role: string;
    name?: string;
    start: string;
    end: string;
    graceBeforeMinutes?: number;
    graceAfterMinutes?: number;
  },
  existing: ShiftTemplate[],
  editingId?: string,
): string | null {
  if (input.role !== "chatter" && input.role !== "dropper") {
    return "Selecciona el rol para este turno.";
  }
  if (!normalizeShiftName(input.name)) {
    return "Selecciona el nombre del turno (Diurno, Tarde o Noche).";
  }
  const start = normalizeShiftTime(input.start);
  const end = normalizeShiftTime(input.end);
  if (!start || !end) {
    return "Indica una hora de inicio y fin válidas (HH:MM).";
  }
  if (start === end) {
    return "La hora de fin debe ser distinta a la de inicio.";
  }
  const graceBefore = input.graceBeforeMinutes ?? 0;
  const graceAfter = input.graceAfterMinutes ?? 0;
  if (!Number.isInteger(graceBefore) || graceBefore < 0 || graceBefore > MAX_GRACE_MINUTES) {
    return `El período de gracia antes debe estar entre 0 y ${MAX_GRACE_MINUTES} minutos.`;
  }
  if (!Number.isInteger(graceAfter) || graceAfter < 0 || graceAfter > MAX_GRACE_MINUTES) {
    return `El período de gracia después debe estar entre 0 y ${MAX_GRACE_MINUTES} minutos.`;
  }
  if (input.role === "chatter" && graceBefore !== 0) {
    return "En Chatters el período de gracia solo aplica después del turno.";
  }
  const duplicate = existing.some(
    (item) =>
      item.id !== editingId &&
      item.role === input.role &&
      item.start === start &&
      item.end === end,
  );
  if (duplicate) {
    return `Ya existe un turno ${start} – ${end} para ${shiftGroupForRole(input.role)}.`;
  }
  return null;
}

export function shiftAssignedEmployees<T extends { role: string; days: ScheduleDay[] }>(
  template: ShiftTemplate,
  employees: T[],
  allTemplates: ShiftTemplate[],
): T[] {
  const otherSharesHours = allTemplates.some(
    (item) => item.id !== template.id && item.start === template.start && item.end === template.end,
  );
  return employees.filter((employee) => {
    const appliesToRole =
      employee.role === template.role ||
      (!otherSharesHours && (employee.role === "owner" || employee.role === "admin"));
    if (!appliesToRole) return false;
    return employee.days.some(
      (day) => day.enabled && normalizeShiftTime(day.start) === template.start && normalizeShiftTime(day.end) === template.end,
    );
  });
}

export function shiftsForRole(role: string, templates?: ShiftPreset[]): ShiftPreset[] | null {
  const source = templates ?? PRESETS;
  if (role === "dropper") return templates ? source.filter((shift) => shift.group === "Droppers") : DROPPER_SHIFTS;
  if (role === "chatter") return templates ? source.filter((shift) => shift.group === "Chatters") : CHATTER_SHIFTS;
  if (role === "owner" || role === "admin") return source;
  return null;
}

export function requiresSchedule(role: string): boolean {
  return role === "chatter" || role === "dropper";
}

export function scheduleError(role: string, days: ScheduleDay[], templates?: ShiftPreset[]): string | null {
  if (!requiresSchedule(role)) return null;
  const shifts = shiftsForRole(role, templates);
  let hasShift = false;
  for (const day of days) {
    if (!day.enabled) continue;
    const start = normalizeShiftTime(day.start);
    const end = normalizeShiftTime(day.end);
    if (!shifts?.some((shift) => shift.start === start && shift.end === end)) {
      const label = WEEKDAYS.find((item) => item.day === day.day)?.label ?? day.day;
      return `Elige un turno válido para el ${label.toLowerCase()}.`;
    }
    hasShift = true;
  }
  return hasShift ? null : "Selecciona al menos un turno en el horario semanal.";
}

export function groupSchedule(days: ScheduleDay[]) {
  const groups = new Map<string, { start: string; end: string; indices: number[] }>();
  WEEKDAYS.forEach(({ day }, index) => {
    const slot = days.find((item) => item.day === day);
    if (!slot?.enabled || !slot.start || !slot.end) return;
    const key = `${slot.start}-${slot.end}`;
    const group = groups.get(key) ?? { start: slot.start, end: slot.end, indices: [] };
    group.indices.push(index);
    groups.set(key, group);
  });
  return Array.from(groups.values(), ({ start, end, indices }) => {
    const ranges: string[] = [];
    const short = (index: number) => WEEKDAYS[index].label.slice(0, 3);
    for (let i = 0; i < indices.length; i++) {
      const first = indices[i];
      while (indices[i + 1] === indices[i] + 1) i++;
      const last = indices[i];
      ranges.push(first === last ? short(first) : `${short(first)}–${short(last)}`);
    }
    return { start, end, label: ranges.join(", ") };
  });
}

const LEGACY_SHIFT_LABELS: Record<string, string> = {
  "09:00-17:00": "9:00 a. m. – 5:00 p. m.",
};

export function shiftLabel(start: string, end: string, templates?: ShiftPreset[]): string | null {
  const s = normalizeShiftTime(start) || start.slice(0, 5);
  const e = normalizeShiftTime(end) || end.slice(0, 5);
  const match = templates?.find((shift) => shift.start === s && shift.end === e)
    ?? PRESETS.find((shift) => shift.start === s && shift.end === e);
  return match?.label ?? LEGACY_SHIFT_LABELS[`${s}-${e}`] ?? null;
}

function parseHhMmMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return hour * 60 + minute;
}

function slotWeeklyIntervals(dayIndex: number, start: string, end: string): [number, number][] {
  if (dayIndex < 0 || dayIndex > 6) return [];
  const startMin = parseHhMmMinutes(start);
  const endMin = parseHhMmMinutes(end);
  if (startMin == null || endMin == null || startMin === endMin) return [];

  const s = dayIndex * 1440 + startMin;
  let e = dayIndex * 1440 + endMin;
  if (e <= s) e += 1440;

  if (e <= WEEK_MINUTES) {
    return [[s, e]];
  }
  return [
    [s, WEEK_MINUTES],
    [0, e - WEEK_MINUTES],
  ];
}

export function scheduleSlotsOverlap(
  dayAIndex: number,
  startA: string,
  endA: string,
  dayBIndex: number,
  startB: string,
  endB: string,
): boolean {
  const intervalsA = slotWeeklyIntervals(dayAIndex, startA, endA);
  const intervalsB = slotWeeklyIntervals(dayBIndex, startB, endB);
  for (const [aStart, aEnd] of intervalsA) {
    for (const [bStart, bEnd] of intervalsB) {
      if (aStart < bEnd && bStart < aEnd) {
        return true;
      }
    }
  }
  return false;
}

export type EmployeeModelConflict = {
  modelId: string;
  modelName: string;
  assignee: string;
  shift: string | null;
};

export function findEmployeeModelConflicts(params: {
  candidateUserId?: string | null;
  role: string;
  isActive: boolean;
  days: ScheduleDay[];
  modelIds: string[];
  employees: Array<{
    id: string;
    name: string;
    role: string;
    is_active: boolean;
    days: ScheduleDay[];
    modelIds: string[];
  }>;
  models: Array<{ id: string; display_name: string; username: string }>;
}): EmployeeModelConflict[] {
  const { role, isActive, candidateUserId, employees } = params;
  if (!isActive || (role !== "chatter" && role !== "dropper")) return [];

  const activeSlots = (days: ScheduleDay[]) => days
    .map((day) => ({ day, index: WEEKDAYS.findIndex((weekday) => weekday.day === day.day) }))
    .filter(({ day, index }) => index >= 0 && day.enabled && slotWeeklyIntervals(index, day.start, day.end).length > 0);

  const candidateSlots = activeSlots(params.days);
  if (candidateSlots.length === 0) return [];

  const uniqueModelIds = [...new Set(params.modelIds.filter(Boolean))];
  if (uniqueModelIds.length === 0) return [];

  const modelNameById = new Map<string, string>();
  for (const model of params.models) {
    const label = model.display_name.trim() || model.username.trim() || "Modelo";
    modelNameById.set(model.id, label);
  }

  const otherEmployees = employees.filter(
    (employee) => employee.id !== candidateUserId && employee.role === role && employee.is_active,
  );

  const conflicts: EmployeeModelConflict[] = [];
  for (const modelId of uniqueModelIds) {
    for (const other of otherEmployees) {
      if (!other.modelIds.includes(modelId)) continue;
      // Both roles use the same weekly overlap rule, including retained assignments.
      const overlap = activeSlots(other.days).find(({ day, index }) =>
        candidateSlots.some(({ day: candidateDay, index: candidateIndex }) =>
          scheduleSlotsOverlap(index, day.start, day.end, candidateIndex, candidateDay.start, candidateDay.end)),
      );
      if (!overlap) continue;

      const { day, index } = overlap;
      const start = day.start.slice(0, 5);
      const end = day.end.slice(0, 5);
      const shift = `${WEEKDAYS[index].label} · ${start}–${end}${end < start ? " (+1)" : ""}`;
      conflicts.push({
        modelId,
        modelName: modelNameById.get(modelId) ?? "Modelo",
        assignee: other.name,
        shift,
      });
      break;
    }
  }
  return conflicts;
}

export function scheduledShiftEndForClockIn(
  clockInIso: string,
  days: ScheduleDay[],
  timeZone = DEFAULT_TIME_ZONE,
): Date | null {
  const clockIn = new Date(clockInIso);
  if (Number.isNaN(clockIn.getTime())) return null;

  const local = zonedParts(clockIn, timeZone);
  const dow = (new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay() + 6) % 7;
  const prevDow = (dow + 6) % 7;
  const minutes = local.hour * 60 + local.minute;

  const slots = days
    .map((day, index) => ({
      index,
      startMin: day.enabled ? parseHhMmMinutes(day.start) : null,
      endMin: day.enabled ? parseHhMmMinutes(day.end) : null,
    }))
    .filter(
      (slot): slot is { index: number; startMin: number; endMin: number } =>
        slot.startMin != null && slot.endMin != null && slot.startMin !== slot.endMin,
    )
    .sort((a, b) => a.startMin - b.startMin);

  if (slots.length === 0) return null;

  let matched = slots.find(
    (slot) =>
      (slot.startMin < slot.endMin &&
        slot.index === dow &&
        minutes >= slot.startMin &&
        minutes < slot.endMin) ||
      (slot.startMin > slot.endMin && slot.index === dow && minutes >= slot.startMin) ||
      (slot.startMin > slot.endMin && slot.index === prevDow && minutes < slot.endMin),
  );

  if (!matched) {
    matched = slots.find(
      (slot) =>
        slot.index === dow &&
        slot.startMin >= minutes &&
        slot.startMin - minutes <= 90,
    );
  }

  if (!matched) return null;

  const endHour = Math.floor(matched.endMin / 60);
  const endMinute = matched.endMin % 60;

  if (matched.startMin < matched.endMin || matched.index !== dow) {
    return zonedDate(local.year, local.month, local.day, endHour, endMinute, 0, timeZone);
  }

  const nextDayParts = zonedParts(addZonedDays(local, 1, timeZone), timeZone);
  return zonedDate(nextDayParts.year, nextDayParts.month, nextDayParts.day, endHour, endMinute, 0, timeZone);
}
