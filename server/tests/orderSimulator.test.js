const test = require("node:test");
const assert = require("node:assert/strict");

const { buildBurst, buildBaseline, MAX_ORDERS } = require("../src/modules/orders/orderSimulator");

const PRODUCTS = [
  { sku: "BVG-COLA-500", name: "Cola 500ml", category: "beverages", unitPrice: 40 },
  { sku: "BVG-JUICE-1L", name: "Orange Juice 1L", category: "beverages", unitPrice: 90 },
  { sku: "SNK-CHIPS-90", name: "Potato Chips 90g", category: "snacks", unitPrice: 30 },
  { sku: "ESS-MILK-500", name: "Milk 500ml", category: "essentials", unitPrice: 28 },
];

const REF = new Date("2026-01-10T12:00:00.000Z");

function burst(overrides = {}) {
  return buildBurst({
    areaId: "area-1",
    products: PRODUCTS,
    focusCategory: "beverages",
    orders: 60,
    durationMinutes: 15,
    referenceTime: REF,
    ...overrides,
  });
}

test("generates the requested number of orders", () => {
  assert.equal(burst({ orders: 40 }).length, 40);
});

test("every order lands inside the requested window, at or before the reference time", () => {
  const windowMs = 15 * 60 * 1000;
  for (const order of burst()) {
    const age = REF.getTime() - order.placedAt.getTime();
    assert.ok(age >= 0, "no order may be in the future");
    assert.ok(age <= windowMs, "no order may predate the window");
  }
});

test("orders are chronological and spread out, not stamped at one instant", () => {
  const orders = burst();
  const times = orders.map((o) => o.placedAt.getTime());
  const sorted = [...times].sort((a, b) => a - b);
  assert.deepEqual(times, sorted, "should be returned in chronological order");
  assert.ok(new Set(times).size > 1, "a burst must not share a single timestamp");
});

test("arrivals ramp up toward now (a surge builds)", () => {
  // With 400 samples the back half of the window should hold clearly more
  // orders than the front half.
  const orders = burst({ orders: 400, durationMinutes: 20 });
  const midpoint = REF.getTime() - 10 * 60 * 1000;
  const recent = orders.filter((o) => o.placedAt.getTime() >= midpoint).length;
  assert.ok(recent > orders.length * 0.6, `expected a recent-weighted ramp, got ${recent}/${orders.length}`);
});

test("baskets vary — this is not one basket replayed", () => {
  const orders = burst({ orders: 80 });
  const signatures = new Set(
    orders.map((o) => o.items.map((i) => `${i.sku}x${i.qty}`).sort().join("|"))
  );
  assert.ok(signatures.size > 5, `expected varied baskets, saw ${signatures.size} distinct`);
});

test("the focus category carries the surge; others appear only as small add-ons", () => {
  const orders = burst({ orders: 300, focusCategory: "beverages" });
  assert.ok(
    orders.every((o) => o.items[0].category === "beverages"),
    "every burst order leads with the focus category"
  );
  const lines = orders.flatMap((o) => o.items);
  const units = (list) => list.reduce((sum, i) => sum + i.qty, 0);
  const otherLines = lines.filter((i) => i.category !== "beverages");
  assert.ok(otherLines.length > 0, "other categories should still appear");
  const otherShare = units(otherLines) / units(lines);
  // Small enough not to push the other categories into surges of their own.
  assert.ok(otherShare < 0.1, `other categories should stay incidental, got ${otherShare.toFixed(2)}`);
});

test("every line item is a real catalog product with a positive quantity", () => {
  const skus = new Set(PRODUCTS.map((p) => p.sku));
  for (const order of burst()) {
    assert.ok(order.items.length >= 1 && order.items.length <= 3);
    for (const item of order.items) {
      assert.ok(skus.has(item.sku), `unknown sku ${item.sku}`);
      assert.ok(Number.isInteger(item.qty) && item.qty > 0);
      assert.ok(item.category, "category is denormalised onto the line");
    }
  }
});

test("line items are deduplicated within an order", () => {
  for (const order of burst({ orders: 100 })) {
    const skus = order.items.map((i) => i.sku);
    assert.equal(new Set(skus).size, skus.length, "a sku must appear at most once per order");
  }
});

test("simulated traffic is tagged and flagged so it is distinguishable", () => {
  const [order] = burst({ orders: 1, eventTags: ["cricket-match"] });
  assert.ok(order.eventTags.includes("simulated"));
  assert.ok(order.eventTags.includes("cricket-match"));
  assert.equal(order.metadata.simulated, true);
});

test("order count is clamped to the documented maximum", () => {
  assert.equal(burst({ orders: MAX_ORDERS + 500 }).length, MAX_ORDERS);
});

test("an unknown focus category falls back to a real one rather than producing nothing", () => {
  const orders = burst({ orders: 20, focusCategory: "does-not-exist" });
  assert.equal(orders.length, 20);
  for (const o of orders) assert.ok(o.items.length > 0);
});

test("no products means no orders (rather than a crash)", () => {
  assert.deepEqual(buildBurst({ areaId: "a", products: [], orders: 10, durationMinutes: 5 }), []);
});

// --- prior-day baseline ---

function baseline(overrides = {}) {
  return buildBaseline({
    areaId: "area-1",
    products: PRODUCTS,
    focusCategory: "beverages",
    orders: 100,
    durationMinutes: 15,
    referenceTime: REF,
    ...overrides,
  });
}

test("baseline lands on prior days, never in the burst's own window", () => {
  const dayMs = 24 * 60 * 60 * 1000;
  for (const order of baseline({ lookbackDays: 5 })) {
    const age = REF.getTime() - order.placedAt.getTime();
    assert.ok(age > 0, "baseline must be in the past");
    assert.ok(age >= dayMs - 15 * 60 * 1000, "baseline must not sit inside today's burst window");
  }
});

test("baseline covers every lookback day, matching the detector's window", () => {
  const dayMs = 24 * 60 * 60 * 1000;
  const days = new Set(
    baseline({ lookbackDays: 5 }).map((o) => Math.round((REF.getTime() - o.placedAt.getTime()) / dayMs))
  );
  assert.deepEqual([...days].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
});

test("baseline volume is a fraction of the burst, so the burst reads as a surge", () => {
  const b = baseline({ orders: 100, ratio: 0.3, lookbackDays: 5 });
  const perDay = b.length / 5;
  // 30% of 100 = ~30/day, with +/-25% jitter.
  assert.ok(perDay > 15 && perDay < 45, `expected ~30 orders/day, got ${perDay}`);
});

test("baseline orders are tagged so they are distinguishable from the burst", () => {
  for (const order of baseline({ orders: 20, lookbackDays: 2 })) {
    assert.ok(order.eventTags.includes("baseline"));
    assert.equal(order.metadata.simulated, true);
  }
});

test("baseline days vary rather than repeating an identical number", () => {
  const dayMs = 24 * 60 * 60 * 1000;
  const counts = {};
  for (const o of baseline({ orders: 200, lookbackDays: 5 })) {
    const day = Math.round((REF.getTime() - o.placedAt.getTime()) / dayMs);
    counts[day] = (counts[day] || 0) + 1;
  }
  assert.ok(new Set(Object.values(counts)).size > 1, "day-to-day volume should jitter");
});
