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

const { findEmployeeModelConflicts, scheduleSlotsOverlap } = await import("../src/shifts.ts");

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
