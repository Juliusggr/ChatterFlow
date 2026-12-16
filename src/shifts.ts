import { addZonedDays, DEFAULT_TIME_ZONE, zonedDate, zonedParts } from "./reports/timeZone";
import { WEEKDAYS, type ScheduleDay } from "./types";

export type ShiftPreset = {
  start: string;
  end: string;
  label: string;
  group: "Droppers" | "Chatters";
};

export const DROPPER_SHIFTS: ShiftPreset[] = [
  { start: "09:00", end: "18:00", label: "9:00 a. m. – 6:00 p. m.", group: "Droppers" },
  { start: "18:00", end: "02:00", label: "6:00 p. m. – 2:00 a. m.", group: "Droppers" },
];

export const CHATTER_SHIFTS: ShiftPreset[] = [
  { start: "08:00", end: "14:00", label: "8:00 a. m. – 2:00 p. m.", group: "Chatters" },
  { start: "14:00", end: "21:00", label: "2:00 p. m. – 9:00 p. m.", group: "Chatters" },
  { start: "21:00", end: "04:00", label: "9:00 p. m. – 4:00 a. m.", group: "Chatters" },
];

const PRESETS = [...DROPPER_SHIFTS, ...CHATTER_SHIFTS];
const WEEK_MINUTES = 7 * 1440;

export function shiftsForRole(role: string): ShiftPreset[] | null {
  if (role === "dropper") return DROPPER_SHIFTS;
  if (role === "chatter") return CHATTER_SHIFTS;
  if (role === "owner" || role === "admin") return PRESETS;
  return null;
}

export function requiresSchedule(role: string): boolean {
  return role === "chatter" || role === "dropper";
}

export function scheduleError(role: string, days: ScheduleDay[]): string | null {
  if (!requiresSchedule(role)) return null;
  const shifts = shiftsForRole(role);
  let hasShift = false;
  for (const day of days) {
    if (!day.enabled) continue;
    if (!shifts?.some((shift) => shift.start === day.start && shift.end === day.end)) {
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

export function shiftLabel(start: string, end: string): string | null {
  const s = start.slice(0, 5);
  const e = end.slice(0, 5);
  const match = PRESETS.find((shift) => shift.start === s && shift.end === e);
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

  const candidateSlots = params.days
    .map((day, index) => ({ day, index }))
    .filter(({ day }) => day.enabled && parseHhMmMinutes(day.start) != null && parseHhMmMinutes(day.end) != null && day.start.slice(0, 5) !== day.end.slice(0, 5));

  if (role === "chatter" && candidateSlots.length === 0) return [];

  // Existing dropper assignments can be kept when editing unrelated details.
  const currentDropper = role === "dropper"
    ? employees.find((employee) => employee.id === candidateUserId && employee.role === role && employee.is_active)
    : undefined;
  const uniqueModelIds = [...new Set(params.modelIds.filter(
    (modelId) => modelId && !currentDropper?.modelIds.includes(modelId),
  ))];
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
      let shift: string | null = null;
      if (role === "chatter") {
        const overlap = candidateSlots.find(({ day, index }) =>
          other.days.some((otherDay, otherIndex) => otherDay.enabled &&
            scheduleSlotsOverlap(index, day.start, day.end, otherIndex, otherDay.start, otherDay.end)),
        );
        if (!overlap) continue;

        const { day, index } = overlap;
        const start = day.start.slice(0, 5);
        const end = day.end.slice(0, 5);
        shift = `${WEEKDAYS[index]?.label ?? day.day} · ${shiftLabel(start, end) ?? `${start}–${end}`}`;
      }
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
