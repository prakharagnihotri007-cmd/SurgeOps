const test = require("node:test");
const assert = require("node:assert/strict");

const {
  calculateCurrentDemand,
  calculateBaselineDemand,
  calculateSurgePercentage,
  calculateSurgeZScore,
} = require("../src/engine/velocity");

// Fixed reference so "current window" and "N days ago" windows are deterministic.
const REF = new Date("2026-01-10T12:00:00.000Z");

function order(minutesAgo, items, ref = REF) {
  return { placedAt: new Date(ref.getTime() - minutesAgo * 60 * 1000), items };
}

test("calculateCurrentDemand sums qty for the matching category within the window", () => {
  const orders = [
    order(10, [{ category: "beverages", sku: "b1", qty: 3 }]),
    order(30, [{ category: "beverages", sku: "b2", qty: 2 }]),
    order(70, [{ category: "beverages", sku: "b1", qty: 5 }]), // outside 60m window
    order(5, [{ category: "snacks", sku: "s1", qty: 9 }]), // wrong category
  ];
  const demand = calculateCurrentDemand({
    orders,
    category: "beverages",
    windowMinutes: 60,
    referenceTime: REF,
  });
  assert.equal(demand, 5);
});

test("calculateCurrentDemand can narrow to a single sku", () => {
  const orders = [
    order(10, [{ category: "beverages", sku: "b1", qty: 3 }]),
    order(20, [{ category: "beverages", sku: "b2", qty: 4 }]),
  ];
  const demand = calculateCurrentDemand({
    orders,
    category: "beverages",
    sku: "b1",
    windowMinutes: 60,
    referenceTime: REF,
  });
  assert.equal(demand, 3);
});

test("calculateBaselineDemand takes the median across lookback days", () => {
  // Same window one, two and three days ago carrying 2, 10 and 6 units.
  const dayMs = 24 * 60;
  const orders = [
    order(dayMs + 10, [{ category: "beverages", sku: "b1", qty: 2 }]),
    order(2 * dayMs + 10, [{ category: "beverages", sku: "b1", qty: 10 }]),
    order(3 * dayMs + 10, [{ category: "beverages", sku: "b1", qty: 6 }]),
  ];
  const { baseline, sampleSize, samples } = calculateBaselineDemand({
    orders,
    category: "beverages",
    windowMinutes: 60,
    referenceTime: REF,
    lookbackDays: 5,
  });
  assert.equal(sampleSize, 5);
  assert.deepEqual(samples, [2, 10, 6, 0, 0]);
  assert.equal(baseline, 2); // median of [0,0,2,6,10]
});

test("calculateBaselineDemand yields a zero baseline when there is no history", () => {
  // Every lookback day contributes a 0 sample, so the median is 0 (not null).
  // The detector separately treats a 0 baseline as INSUFFICIENT_BASELINE.
  const { baseline, sampleSize, samples } = calculateBaselineDemand({
    orders: [],
    category: "beverages",
    windowMinutes: 60,
    referenceTime: REF,
  });
  assert.equal(baseline, 0);
  assert.equal(sampleSize, 5);
  assert.deepEqual(samples, [0, 0, 0, 0, 0]);
});

test("calculateSurgePercentage computes percent increase over baseline", () => {
  assert.equal(calculateSurgePercentage(15, 10), 50);
  assert.equal(calculateSurgePercentage(10, 10), 0);
});

test("calculateSurgePercentage guards against a zero/null baseline", () => {
  assert.equal(calculateSurgePercentage(5, 0), null);
  assert.equal(calculateSurgePercentage(5, null), null);
});

test("calculateSurgeZScore separates real spikes from low-volume noise", () => {
  // Same +50%, very different evidence: 2 -> 3 units is noise, 40 -> 60 is not.
  assert.ok(calculateSurgeZScore(3, 2, 5) < 1);
  assert.ok(calculateSurgeZScore(60, 40, 5) > 2.5);
  // Inflation for a 5-sample median baseline is 1 + pi/10.
  const expected = (60 - 40) / Math.sqrt((1 + Math.PI / 10) * 40);
  assert.ok(Math.abs(calculateSurgeZScore(60, 40, 5) - expected) < 1e-12);
});

test("calculateSurgeZScore floors tiny baselines and handles a missing one", () => {
  // baseline 0.2: the variance term uses max(baseline, 1) so one extra unit isn't a huge score
  const expected = (1 - 0.2) / Math.sqrt(1 + Math.PI / 10);
  assert.ok(Math.abs(calculateSurgeZScore(1, 0.2, 5) - expected) < 1e-12);
  assert.ok(calculateSurgeZScore(1, 0.2, 5) < 1);
  assert.equal(calculateSurgeZScore(5, null), null);
});

// --- weekend-aware baseline -------------------------------------------------

const { computeWeekendFactors } = require("../src/engine/velocity");
const DAY = 24 * 60 * 60 * 1000;
// 2026-01-10 is a Saturday, 2026-01-12 a Monday (local time).
const SAT_NOON = new Date(2026, 0, 10, 12, 0);
const MON_NOON = new Date(2026, 0, 12, 12, 0);

// One order 30 min before the reference time on each of the previous 5 days.
function sameHourHistory(ref, qtyForDay) {
  const orders = [];
  for (let d = 1; d <= 5; d++) {
    const placedAt = new Date(ref.getTime() - d * DAY - 30 * 60 * 1000);
    orders.push({ placedAt, items: [{ category: "snacks", qty: qtyForDay(placedAt) }] });
  }
  return orders;
}

test("calculateBaselineDemand scales weekday history up on a weekend", () => {
  const orders = sameHourHistory(SAT_NOON, () => 40); // Mon–Fri, all weekdays
  const plain = calculateBaselineDemand({ orders, category: "snacks", windowMinutes: 60, referenceTime: SAT_NOON });
  const adjusted = calculateBaselineDemand({ orders, category: "snacks", windowMinutes: 60, referenceTime: SAT_NOON, weekendFactor: 1.25 });
  assert.equal(plain.baseline, 40);
  assert.equal(adjusted.baseline, 50);
  assert.deepEqual(adjusted.samples, [40, 40, 40, 40, 40]); // raw samples are untouched
});

test("calculateBaselineDemand scales weekend history down on a weekday", () => {
  // Monday's previous 5 days: Sun, Sat (busier) then Fri, Thu, Wed.
  const orders = sameHourHistory(MON_NOON, (t) => ([0, 6].includes(t.getDay()) ? 60 : 40));
  const { baseline } = calculateBaselineDemand({ orders, category: "snacks", windowMinutes: 60, referenceTime: MON_NOON, weekendFactor: 1.5 });
  assert.equal(baseline, 40); // 60 / 1.5 = 40 on every day
});

function dailyOrders(fromDay, toDay, qtyFor) {
  const orders = [];
  for (const d = new Date(fromDay); d < toDay; d.setDate(d.getDate() + 1)) {
    orders.push({ placedAt: new Date(d.getTime() + 10 * 60 * 60 * 1000), items: [{ category: "snacks", qty: qtyFor(d) }] });
  }
  return orders;
}

test("computeWeekendFactors is weekend-day average ÷ weekday average", () => {
  const today = new Date(2026, 0, 19); // Monday
  const from = new Date(2026, 0, 5); // 14 days earlier
  const orders = dailyOrders(from, today, (d) => ([0, 6].includes(d.getDay()) ? 15 : 10));
  assert.deepEqual(computeWeekendFactors(orders, { referenceTime: new Date(2026, 0, 19, 9), days: 14 }), { snacks: 1.5 });
});

test("computeWeekendFactors needs a weekend and two weekdays, and clamps extremes", () => {
  // A store that opened on Tuesday the 13th: Wed-Fri complete (Tue skipped as partial), no weekend yet.
  const ref = new Date(2026, 0, 17, 9); // Saturday morning
  const young = dailyOrders(new Date(2026, 0, 13), new Date(2026, 0, 17), () => 10);
  assert.deepEqual(computeWeekendFactors(young, { referenceTime: ref, days: 14 }), {});

  const today = new Date(2026, 0, 19);
  const extreme = dailyOrders(new Date(2026, 0, 5), today, (d) => ([0, 6].includes(d.getDay()) ? 100 : 10));
  assert.deepEqual(computeWeekendFactors(extreme, { referenceTime: today, days: 14 }), { snacks: 2 });
  assert.deepEqual(computeWeekendFactors([], { referenceTime: today }), {});
});
