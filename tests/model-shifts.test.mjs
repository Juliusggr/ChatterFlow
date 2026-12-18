import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// The Vite source uses extensionless TS imports. Resolve those in Node's test runner.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(specifier + ".ts", context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  defaultShiftTemplates,
  findEmployeeModelConflicts,
  formatGraceMinutes,
  formatShiftDuration,
  formatShiftGraceSummary,
  formatShiftRangeLabel,
  makeShiftTemplate,
  scheduleError,
  scheduleSlotsOverlap,
  shiftAssignedEmployees,
  shiftClockAtOffset,
  shiftLabel,
  shiftsForRole,
  validateShiftTemplateInput,
} = await import("../src/shifts.ts");

const shift = (day, start, end) => ({ day, enabled: true, start, end });
const model = { id: "model", display_name: "Modelo de prueba", username: "model" };

function conflicts(role, candidateDays, otherDays, overrides = {}) {
  const other = {
    id: "other",
    name: "Otro empleado",
    role,
    is_active: true,
    days: otherDays,
    modelIds: [model.id],
    ...overrides.other,
  };
  return findEmployeeModelConflicts({
    candidateUserId: "candidate",
    role,
    isActive: true,
    days: candidateDays,
    modelIds: [model.id],
    employees: [other, ...(overrides.employees ?? [])],
    models: [model],
    ...overrides.candidate,
  });
}

test("droppers can share a model in consecutive shifts", () => {
  const days = ["mon", "tue", "wed", "thu", "fri", "sat"];
  assert.deepEqual(conflicts("dropper",
    days.map(day => shift(day, "18:00", "02:00")),
    days.map(day => shift(day, "09:00", "18:00"))), []);
});

test("droppers cannot share a model in overlapping shifts", () => {
  const night = [shift("mon", "18:00", "02:00")];
  const result = conflicts("dropper", night, night);
  assert.equal(result.length, 1);
  assert.equal(result[0].assignee, "Otro empleado");
  assert.match(result[0].shift, /Lunes.*18:00.*02:00/);
});

test("chatters can share a model in consecutive shifts but not overlapping ones", () => {
  const morning = [shift("mon", "08:00", "14:00")];
  assert.deepEqual(conflicts("chatter", morning, [shift("mon", "14:00", "21:00")]), []);
  assert.equal(conflicts("chatter", morning, [shift("mon", "13:00", "21:00")]).length, 1);
});

test("the same hours on different days are allowed, regardless of array order", () => {
  assert.deepEqual(conflicts("dropper", [shift("mon", "09:00", "18:00")],
    [shift("tue", "09:00", "18:00")]), []);
  assert.equal(conflicts("dropper", [shift("fri", "09:00", "18:00"), shift("mon", "09:00", "18:00")],
    [shift("mon", "09:00", "18:00")]).length, 1);
});

test("overnight overlap accounts for the next day and the weekly boundary", () => {
  assert.equal(scheduleSlotsOverlap(0, "18:00", "02:00", 1, "01:00", "08:00"), true);
  assert.equal(scheduleSlotsOverlap(6, "18:00", "02:00", 0, "01:00", "08:00"), true);
  assert.equal(scheduleSlotsOverlap(6, "18:00", "02:00", 0, "02:00", "08:00"), false);
  assert.equal(conflicts("dropper", [shift("sun", "18:00", "02:00")],
    [shift("mon", "01:00", "08:00")]).length, 1);
});

test("changing the schedule must revalidate already assigned models", () => {
  const morning = [shift("mon", "09:00", "18:00")];
  const existing = {
    id: "candidate",
    name: "Empleado editado",
    role: "dropper",
    is_active: true,
    days: [shift("mon", "18:00", "02:00")],
    modelIds: [model.id],
  };
  assert.equal(conflicts("dropper", morning, morning, { employees: [existing] }).length, 1);
});

test("different roles, inactive employees and the employee being edited do not block a model", () => {
  const days = [shift("mon", "09:00", "18:00")];
  assert.deepEqual(conflicts("dropper", days, days, { other: { role: "chatter" } }), []);
  assert.deepEqual(conflicts("dropper", days, days, { other: { is_active: false } }), []);
  assert.deepEqual(conflicts("dropper", days, days, { other: { id: "candidate" } }), []);
  assert.deepEqual(conflicts("dropper", days, days, { candidate: { isActive: false } }), []);
  assert.deepEqual(conflicts("dropper", [], days), []);
});

test("shift template formatting handles standard, midnight and overnight ranges", () => {
  assert.equal(formatShiftRangeLabel("09:00", "18:00"), "9:00 a. m. – 6:00 p. m.");
  assert.equal(formatShiftRangeLabel("00:00", "12:30"), "12:00 a. m. – 12:30 p. m.");
  assert.equal(formatShiftRangeLabel("21:00:00", "04:00:00"), "9:00 p. m. – 4:00 a. m.");
  assert.equal(formatShiftDuration("08:00", "14:00"), "6 h");
  assert.equal(formatShiftDuration("21:00", "04:00"), "7 h");
  assert.equal(formatShiftDuration("09:00", "17:30"), "8 h 30 min");
  assert.equal(formatShiftDuration("09:00", "09:00"), "");
});

test("shift template validation enforces uniqueness per role and valid times", () => {
  const templates = defaultShiftTemplates();
  const chatterMorning = templates.find((item) => item.role === "chatter" && item.start === "08:00");
  assert.ok(chatterMorning);
  assert.equal(chatterMorning.name, "Diurno");
  assert.equal(templates.find((item) => item.role === "chatter" && item.start === "14:00")?.name, "Tarde");
  assert.equal(templates.find((item) => item.role === "chatter" && item.start === "21:00")?.name, "Noche");
  assert.equal(templates.find((item) => item.role === "dropper" && item.start === "09:00")?.name, "Diurno");
  assert.equal(templates.find((item) => item.role === "dropper" && item.start === "18:00")?.name, "Noche");

  assert.equal(validateShiftTemplateInput({ role: "chatter", name: "Diurno", start: "06:00", end: "12:00" }, templates), null);
  // Same hours on a different role are allowed.
  assert.equal(validateShiftTemplateInput({ role: "dropper", name: "Diurno", start: "08:00", end: "14:00" }, templates), null);
  // Editing a shift without changing hours does not collide with itself.
  assert.equal(
    validateShiftTemplateInput({ role: "chatter", name: "Diurno", start: "08:00", end: "14:00" }, templates, chatterMorning.id),
    null,
  );
  assert.match(validateShiftTemplateInput({ role: "chatter", name: "Diurno", start: "08:00", end: "14:00" }, templates) ?? "", /Ya existe/);
  assert.match(validateShiftTemplateInput({ role: "chatter", name: "Tarde", start: "10:00", end: "10:00" }, templates) ?? "", /distinta/);
  assert.match(validateShiftTemplateInput({ role: "chatter", name: "Mañana", start: "06:00", end: "12:00" }, templates) ?? "", /Diurno, Tarde o Noche/);
  assert.match(validateShiftTemplateInput({ role: "chatter", name: "", start: "06:00", end: "12:00" }, templates) ?? "", /Diurno, Tarde o Noche/);
  assert.match(validateShiftTemplateInput({ role: "admin", name: "Diurno", start: "06:00", end: "12:00" }, templates) ?? "", /rol/);
});

test("shiftAssignedEmployees matches role scope and shared-hours owner/admin rule", () => {
  const chatterShared = makeShiftTemplate({ id: "c1", role: "chatter", name: "Diurno", start: "09:00", end: "18:00" });
  const dropperShared = makeShiftTemplate({ id: "d1", role: "dropper", name: "Diurno", start: "09:00", end: "18:00" });
  const uniqueNight = makeShiftTemplate({ id: "c2", role: "chatter", name: "Noche", start: "22:00", end: "05:00" });
  const templates = [chatterShared, dropperShared, uniqueNight];

  const employees = [
    { id: "e1", role: "chatter", days: [shift("mon", "09:00", "18:00")] },
    { id: "e2", role: "dropper", days: [shift("mon", "09:00", "18:00")] },
    { id: "e3", role: "admin", days: [shift("mon", "09:00", "18:00")] },
    { id: "e4", role: "owner", days: [shift("tue", "22:00", "05:00")] },
    { id: "e5", role: "chatter", days: [shift("tue", "22:00:00", "05:00:00")] },
  ];

  // Shared hours only match their own role, not admin/owner.
  assert.deepEqual(shiftAssignedEmployees(chatterShared, employees, templates).map((e) => e.id), ["e1"]);
  assert.deepEqual(shiftAssignedEmployees(dropperShared, employees, templates).map((e) => e.id), ["e2"]);
  // Unique hours match their role plus admin/owner.
  assert.deepEqual(shiftAssignedEmployees(uniqueNight, employees, templates).map((e) => e.id), ["e4", "e5"]);
});

test("shiftsForRole, scheduleError and shiftLabel respect custom shift templates", () => {
  const custom = [
    makeShiftTemplate({ id: "c1", role: "chatter", name: "Diurno", start: "07:00", end: "13:00" }),
    makeShiftTemplate({ id: "d1", role: "dropper", name: "Tarde", start: "12:00", end: "20:00" }),
  ];

  assert.equal(shiftsForRole("chatter", custom)?.length, 1);
  assert.equal(shiftsForRole("dropper", custom)?.length, 1);
  assert.equal(shiftsForRole("owner", custom)?.length, 2);
  assert.equal(scheduleError("chatter", [shift("mon", "07:00", "13:00")], custom), null);
  assert.match(scheduleError("chatter", [shift("mon", "08:00", "14:00")], custom) ?? "", /turno válido/);
  assert.equal(shiftLabel("07:00", "13:00", custom), "7:00 a. m. – 1:00 p. m.");
});

test("grace periods enforce role rules, defaults and formatting", () => {
  const templates = defaultShiftTemplates();
  const dropperNight = templates.find((item) => item.role === "dropper" && item.start === "18:00");
  const chatterNight = templates.find((item) => item.role === "chatter" && item.start === "21:00");
  const chatterDay = templates.find((item) => item.role === "chatter" && item.start === "08:00");
  assert.equal(dropperNight?.graceBeforeMinutes, 0);
  assert.equal(dropperNight?.graceAfterMinutes, 120);
  assert.equal(chatterNight?.graceBeforeMinutes, 0);
  assert.equal(chatterNight?.graceAfterMinutes, 60);
  assert.equal(chatterDay?.graceBeforeMinutes, 0);
  assert.equal(chatterDay?.graceAfterMinutes, 0);

  assert.equal(formatGraceMinutes(0), "0 min");
  assert.equal(formatGraceMinutes(45), "45 min");
  assert.equal(formatGraceMinutes(60), "1 h");
  assert.equal(formatGraceMinutes(90), "1 h 30 min");
  assert.equal(formatShiftGraceSummary("dropper", 30, 120), "Antes: 30 min · Después: 2 h");
  assert.equal(formatShiftGraceSummary("chatter", 30, 60), "Después: 1 h");
  assert.equal(formatShiftGraceSummary("chatter", 0, 0), "Sin gracia");
  assert.equal(shiftClockAtOffset("09:00", -30), "08:30");
  assert.equal(shiftClockAtOffset("00:30", -60), "23:30");
  assert.equal(shiftClockAtOffset("23:30", 60), "00:30");
  assert.equal(shiftClockAtOffset("02:00", 120), "04:00");

  // Droppers accept both before and after grace periods.
  assert.equal(
    validateShiftTemplateInput(
      { role: "dropper", name: "Diurno", start: "08:00", end: "16:00", graceBeforeMinutes: 30, graceAfterMinutes: 90 },
      templates,
    ),
    null,
  );
  // Chatters only accept grace after shift end.
  assert.match(
    validateShiftTemplateInput(
      { role: "chatter", name: "Diurno", start: "07:00", end: "13:00", graceBeforeMinutes: 15, graceAfterMinutes: 30 },
      templates,
    ) ?? "",
    /solo aplica después/,
  );
  assert.equal(
    validateShiftTemplateInput(
      { role: "chatter", name: "Diurno", start: "07:00", end: "13:00", graceBeforeMinutes: 0, graceAfterMinutes: 45 },
      templates,
    ),
    null,
  );
  assert.match(
    validateShiftTemplateInput(
      { role: "dropper", name: "Diurno", start: "08:00", end: "16:00", graceBeforeMinutes: -5, graceAfterMinutes: 0 },
      templates,
    ) ?? "",
    /0 y 720/,
  );
  assert.match(
    validateShiftTemplateInput(
      { role: "chatter", name: "Diurno", start: "07:00", end: "13:00", graceBeforeMinutes: 0, graceAfterMinutes: 721 },
      templates,
    ) ?? "",
    /0 y 720/,
  );
});
