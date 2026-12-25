import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const source = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(source) && specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(specifier + ".ts", context);
    }
    return nextResolve(specifier, context);
  },
});

const { mergeAttributedModelSales } = await import("../src/reports/data.ts");

const at = (time) => `2026-12-22T${time}-04:00`;
function sale(time, category = "ppv") {
  return {
    employeeId: "a", role: "chatter", name: "A", modelId: "m",
    category, at: at(time), gross: 10, net: 8, fanId: "1",
  };
}

function attribute(recordedSales, modelSaleTx = [], slots = []) {
  return mergeAttributedModelSales({
    timeZone: "America/Caracas",
    chatters: [{ id: "a", name: "A" }],
    accountsByChatter: new Map([["a", [{ modelId: "m", name: "M" }]]]),
    slotsByChatter: new Map([["a", slots]]),
    shifts: [{
      id: "shift", userId: "a", status: "completed",
      clockIn: "2026-12-21T20:50:00-04:00", clockOut: at("04:00:00"),
    }],
    recordedSales,
    modelSaleTx,
  });
}

test("an overnight check-in covers its grace period even when the next scheduled shift has begun", () => {
  const slots = [
    { day: 0, start: 21 * 60, end: 4 * 60, graceAfterMinutes: 60 },
    { day: 1, start: 4 * 60, end: 10 * 60 },
  ];
  const sales = [sale("03:50:00"), sale("04:59:59"), sale("05:00:00", "tip"), sale("06:00:00")];
  assert.deepEqual(attribute(sales, [], slots).map((s) => s.at), [at("03:50:00"), at("04:59:59")]);
});

test("sales deduplication keeps the exact five-minute PPV and two-minute tip boundaries", () => {
  const sales = [
    sale("01:05:00"), sale("01:04:59.999"), sale("01:00:00"),
    sale("02:02:00", "tip"), sale("02:01:59.999", "tip"), sale("02:00:00", "tip"),
  ];
  assert.deepEqual(attribute(sales).map((s) => s.at), [
    at("01:00:00"), at("01:05:00"), at("02:00:00"), at("02:02:00"),
  ]);
});

test("a transaction matches one sale up to ten minutes away, including both endpoints", () => {
  const tx = (time) => ({ ...sale(time), txId: time });
  const sales = [sale("01:00:00"), sale("02:00:00")];
  const transactions = [tx("00:50:00"), tx("01:10:00"), tx("02:10:00"), tx("02:30:00")];
  assert.deepEqual(attribute(sales, transactions).map((s) => s.at), [
    at("01:00:00"), at("01:10:00"), at("02:00:00"), at("02:30:00"),
  ]);
});
