const test = require("node:test");
const assert = require("node:assert/strict");

// The detector reads thresholds from MongoDB; point it at a fixed config before
// it is loaded (it captures getActiveConfig at require time).
const thresholds = require("../src/config/thresholds");
let config = {
  defaults: { surgePctThreshold: 50, windowMinutes: 60, minZScore: 2 },
  byCategory: {},
  sensitivityMultipliers: { low: 1.2, medium: 1.0, high: 0.8 },
};
thresholds.getActiveConfig = async () => config;
const { detectSurge } = require("../src/engine/detectors/ruleBasedDetector");

const REF = new Date("2026-01-10T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const area = { _id: "a1", config: { surgeSensitivity: "medium" } };

// `perDay` units in the same hour on each of the previous 5 days, `now` units in the current hour.
function history(perDay, now) {
  const orders = [];
  for (let d = 1; d <= 5; d++) {
    orders.push({ placedAt: new Date(REF.getTime() - d * 24 * HOUR - 30 * 60 * 1000), items: [{ category: "snacks", qty: perDay }] });
  }
  orders.push({ placedAt: new Date(REF.getTime() - 30 * 60 * 1000), items: [{ category: "snacks", qty: now }] });
  return orders;
}

const run = (orders) => detectSurge({ orders, area, category: "snacks", windowMinutes: 60, referenceTime: REF });

test("a large, significant spike is a surge", async () => {
  const r = await run(history(40, 80)); // +100%, z ≈ 5.5
  assert.equal(r.surgeDetected, true);
  assert.ok(r.zScore > 2);
  assert.equal(r.severity, "high");
});

test("+50% on a tiny baseline is treated as noise, not a surge", async () => {
  const r = await run(history(2, 4)); // +100% but only 2 extra units: z ≈ 1.2
  assert.equal(r.surgePercentage, 100);
  assert.ok(r.zScore < 2);
  assert.equal(r.surgeDetected, false);
  assert.equal(r.severity, null);
});

test("a significant but small increase is still below the percentage threshold", async () => {
  const r = await run(history(400, 500)); // +25%, z ≈ 4.4
  assert.ok(r.zScore > 2);
  assert.equal(r.surgeDetected, false);
});

test("minZScore is configurable (0 restores the percentage-only rule)", async () => {
  config = { ...config, defaults: { ...config.defaults, minZScore: 0 } };
  try {
    const r = await run(history(2, 4));
    assert.equal(r.surgeDetected, true);
  } finally {
    config = { ...config, defaults: { ...config.defaults, minZScore: 2 } };
  }
});

test("no baseline history still raises INSUFFICIENT_BASELINE", async () => {
  await assert.rejects(run([{ placedAt: new Date(REF.getTime() - 10 * 60 * 1000), items: [{ category: "snacks", qty: 9 }] }]), {
    code: "INSUFFICIENT_BASELINE",
  });
});

// Small store, 6 units/hour normally: hourly orders at -30 and -90 minutes.
function twoHourHistory(lastHour, hourBefore) {
  const orders = [];
  for (let d = 0; d <= 5; d++) {
    const dayRef = REF.getTime() - d * 24 * HOUR;
    orders.push({ placedAt: new Date(dayRef - 30 * 60 * 1000), items: [{ category: "snacks", qty: d === 0 ? lastHour : 6 }] });
    orders.push({ placedAt: new Date(dayRef - 90 * 60 * 1000), items: [{ category: "snacks", qty: d === 0 ? hourBefore : 6 }] });
  }
  return orders;
}

test("a moderate rise too small to prove in one hour is confirmed when it lasts two hours", async () => {
  const r = await run(twoHourHistory(11, 11)); // +83% for two hours running
  assert.ok(r.zScore < 2, "one hour alone is not significant");
  assert.equal(r.surgeDetected, true);
  assert.equal(r.confirmedBy, "sustained");
  assert.ok(r.sustainedZScore >= 2);
});

test("the same one-hour rise after a normal hour is not confirmed", async () => {
  const r = await run(twoHourHistory(11, 6));
  assert.equal(r.surgeDetected, false);
  assert.equal(r.confirmedBy, null);
});

test("a weekend factor stops normal weekend demand from looking like a surge", async () => {
  // Saturday (local), Mon-Fri history at 40/hour, today 60: +50% vs weekdays,
  // but only +20% vs a normal Saturday (factor 1.25).
  const sat = new Date(2026, 0, 10, 12, 0);
  const orders = [];
  for (let d = 0; d <= 5; d++) {
    orders.push({ placedAt: new Date(sat.getTime() - d * 24 * HOUR - 30 * 60 * 1000), items: [{ category: "snacks", qty: d === 0 ? 60 : 40 }] });
  }
  const args = { orders, area, category: "snacks", windowMinutes: 60, referenceTime: sat };
  assert.equal((await detectSurge(args)).surgeDetected, true);
  const adjusted = await detectSurge({ ...args, weekendFactor: 1.25 });
  assert.equal(adjusted.baselineDemand, 50);
  assert.equal(adjusted.surgeDetected, false);
});
