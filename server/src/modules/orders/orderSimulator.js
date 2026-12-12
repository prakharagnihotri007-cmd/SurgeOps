/**
 * orderSimulator.js
 * Generates a realistic burst of orders for one dark store, the way real
 * traffic actually arrives — many small, *different* baskets trickling in over
 * a window — rather than the same basket replayed N times at one instant.
 *
 * Pure: no DB, no clock beyond the reference time it is handed, so it can be
 * unit-tested directly.
 *
 * Shape of a simulated burst:
 *  - Arrival times ramp UP toward "now" (a surge builds, it doesn't appear flat).
 *  - Each order is its own basket: 1-3 line items drawn from the real catalog.
 *  - The focus category dominates (that's what's surging) but doesn't monopolise
 *    — shoppers still put other things in the basket.
 *  - Quantities are mostly small with an occasional bulk buy.
 */

const MAX_ORDERS = 500;
const MAX_DURATION_MINUTES = 180;
const BASELINE_LOOKBACK_DAYS = 5; // the detector's baseline window

// A burst is the extra demand an event causes, so every order leads with the
// surging category and further lines are mostly more of it. This share of
// add-on lines is instead a single unit from another category (a loaf of bread
// with the cola): kept small, so a beverages burst doesn't push snacks and
// essentials over their own surge thresholds too.
const ADDON_OTHER_SHARE = 0.15;

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

/** 1 item most of the time, sometimes 2, occasionally 3. */
function basketSize() {
  const r = Math.random();
  if (r < 0.55) return 1;
  if (r < 0.85) return 2;
  return 3;
}

/** Small quantities dominate; ~8% of lines are a bulk buy. */
function lineQty() {
  if (Math.random() < 0.08) return 5 + Math.floor(Math.random() * 5); // 5-9
  const r = Math.random();
  if (r < 0.45) return 1;
  if (r < 0.75) return 2;
  if (r < 0.92) return 3;
  return 4;
}

/**
 * Minutes before the reference time that this order arrived. Squaring a uniform
 * draw biases toward 0, so arrivals cluster nearer "now" — the ramp of a surge.
 */
function minutesAgo(durationMinutes) {
  return durationMinutes * Math.random() ** 2;
}

function groupByCategory(products) {
  const byCategory = new Map();
  for (const p of products) {
    if (!byCategory.has(p.category)) byCategory.set(p.category, []);
    byCategory.get(p.category).push(p);
  }
  return byCategory;
}

/**
 * @param {object} opts
 * @param {string}   opts.areaId
 * @param {object[]} opts.products      - catalog rows ({ sku, category, ... })
 * @param {string}   [opts.focusCategory] - the category driving the surge
 * @param {number}   opts.orders        - how many orders to generate
 * @param {number}   opts.durationMinutes - window they arrived over
 * @param {string[]} [opts.eventTags]   - extra tags to stamp on every order
 * @param {Date}     [opts.referenceTime]
 * @returns {object[]} order payloads (unpriced — the service prices them)
 */
function buildBurst({
  areaId,
  products,
  focusCategory,
  orders,
  durationMinutes,
  eventTags = [],
  referenceTime = new Date(),
}) {
  const byCategory = groupByCategory(products);
  const categories = [...byCategory.keys()];
  if (categories.length === 0) return [];

  const focus = byCategory.has(focusCategory) ? focusCategory : pick(categories);
  const others = categories.filter((c) => c !== focus);
  const count = Math.max(1, Math.min(MAX_ORDERS, Math.floor(orders)));
  const window = Math.max(1, Math.min(MAX_DURATION_MINUTES, durationMinutes));

  const built = [];
  for (let i = 0; i < count; i += 1) {
    const lines = new Map(); // sku -> {sku, qty, category}, so repeats merge

    const size = basketSize();
    for (let line = 0; line < size; line += 1) {
      const addOther = line > 0 && others.length > 0 && Math.random() < ADDON_OTHER_SHARE;
      const category = addOther ? pick(others) : focus;
      const product = pick(byCategory.get(category));
      const qty = addOther ? 1 : lineQty();

      const existing = lines.get(product.sku);
      if (existing) existing.qty += qty;
      else lines.set(product.sku, { sku: product.sku, qty, category: product.category });
    }

    const placedAt = new Date(referenceTime.getTime() - minutesAgo(window) * 60 * 1000);

    built.push({
      areaId,
      items: [...lines.values()],
      status: "confirmed",
      eventTags: [...new Set(["simulated", ...eventTags])],
      placedAt,
      // Marks these as generated traffic so they are distinguishable from real
      // ingestion in the DB.
      metadata: { simulated: true },
    });
  }

  // Chronological, so the feed reads naturally.
  built.sort((a, b) => a.placedAt - b.placedAt);
  return built;
}

/**
 * Background trading on the *previous* days, in the same clock window as the
 * burst.
 *
 * Without this a freshly-simulated store has no history, the baseline median is
 * 0, and engine/detectors/ruleBasedDetector.js refuses to call anything a surge
 * (INSUFFICIENT_BASELINE) — so a spike alone can look like it "did nothing".
 * Laying down ordinary trading first is what makes the store a *working* one:
 * the burst then reads as a genuine multiple of a real baseline.
 *
 * @param {number} [opts.ratio=0.3] - normal-day volume as a fraction of the burst
 * @param {number} [opts.lookbackDays=5] - must cover the detector's baseline window
 */
function buildBaseline({
  areaId,
  products,
  focusCategory,
  orders,
  durationMinutes,
  ratio = 0.3,
  lookbackDays = BASELINE_LOOKBACK_DAYS,
  eventTags = [],
  referenceTime = new Date(),
}) {
  const perDay = Math.max(1, Math.round(orders * ratio));
  const dayMs = 24 * 60 * 60 * 1000;
  const all = [];

  for (let day = 1; day <= lookbackDays; day += 1) {
    // ±25% day-to-day variation, so the baseline is a believable median rather
    // than the same number repeated.
    const jittered = Math.max(1, Math.round(perDay * (0.75 + Math.random() * 0.5)));
    const dayOrders = buildBurst({
      areaId,
      products,
      focusCategory,
      orders: jittered,
      durationMinutes,
      eventTags: ["baseline", ...eventTags],
      referenceTime: new Date(referenceTime.getTime() - day * dayMs),
    });
    all.push(...dayOrders);
  }

  all.sort((a, b) => a.placedAt - b.placedAt);
  return all;
}

module.exports = { buildBurst, buildBaseline, MAX_ORDERS, MAX_DURATION_MINUTES, BASELINE_LOOKBACK_DAYS };
