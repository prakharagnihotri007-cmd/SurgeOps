/**
 * seed_demo.js — `npm run demo:data`
 *
 * Loads a realistic, demo-ready dataset into ONE account (the demo account by
 * default) and leaves every other account in the database alone. Re-run it
 * right before a demo: history always ends "now", so baselines exist whatever
 * the time of day and the live surges below are fresh.
 *
 * What it does, for the six stores listed in STORES (matched by name within
 * the account; created if missing):
 *   1. Deletes those stores' existing orders, surge alerts and transfer
 *      recommendations (only those stores), and resets their stock levels.
 *   2. Writes 15 days of hourly order history: daily rhythm, each store's own
 *      weekend pattern, sunny-hour beverage lifts and random variation.
 *   3. Adds live surges: a sharp beverages spike at Koramangala (match night),
 *      a snacks surge building over two hours at Indiranagar, and a smaller
 *      two-hour essentials rise at Electronic City.
 *   4. Trains the demand-forecast model and runs surge detection, so alerts
 *      and transfer suggestions are waiting on the dashboard.
 *
 * Usage:  npm run demo:data [-- --email=someone@example.com]
 * The account must already exist (sign up in the app, or `npm run seed`).
 * Passwords are never touched.
 */

const dns = require("dns");
dns.setServers(["8.8.8.8", "1.1.1.1"]);

require("dotenv").config({ quiet: true });
const mongoose = require("mongoose");

const User = require("../modules/users/user.model");
const Area = require("../modules/areas/area.model");
const Order = require("../modules/orders/order.model");
const Product = require("../modules/products/product.model");
const SurgeAlert = require("../modules/surges/surgeAlert.model");
const Recommendation = require("../modules/recommendations/recommendation.model");

const HOUR = 60 * 60 * 1000;
const HISTORY_DAYS = 15; // two full weekends for the weekend-vs-weekday profile

const emailArg = process.argv.find((a) => a.startsWith("--email="));
const EMAIL = emailArg ? emailArg.slice("--email=".length).trim().toLowerCase() : "demo@surgeops.local";

// Units per hour at the daily peak level 1.0, before the store's size scale.
const BASE_RATE = { beverages: 12, snacks: 9, essentials: 10 };
const CATEGORIES = Object.keys(BASE_RATE);

// Share of peak demand by hour of day (local time). Night hours stay at 25%+
// so even the smallest store has a non-zero baseline at any demo time.
const DAILY_RHYTHM = [
  0.4, 0.3, 0.25, 0.25, 0.3, 0.4, 0.55, 0.85, 1.05, 1.0, 0.9, 0.85,
  0.95, 0.9, 0.8, 0.85, 0.95, 1.2, 1.4, 1.35, 1.15, 0.85, 0.65, 0.5,
];

const PRODUCTS = [
  { sku: "BVG-COLA-500", name: "Cola 500ml", category: "beverages", subCategory: "carbonated", unitPrice: 40, tags: ["cold-drink", "summer", "match-day"] },
  { sku: "BVG-JUICE-1L", name: "Orange Juice 1L", category: "beverages", subCategory: "juice", unitPrice: 90, tags: ["breakfast"] },
  { sku: "SNK-CHIPS-90", name: "Potato Chips 90g", category: "snacks", subCategory: "chips", unitPrice: 20, tags: ["match-day"] },
  { sku: "SNK-NAMKEEN-150", name: "Namkeen Mix 150g", category: "snacks", subCategory: "namkeen", unitPrice: 45, tags: [] },
  { sku: "ESS-MILK-500", name: "Milk 500ml", category: "essentials", subCategory: "dairy", unitPrice: 30, tags: ["daily"], perishable: true },
  { sku: "ESS-BREAD-400", name: "Bread Loaf 400g", category: "essentials", subCategory: "bakery", unitPrice: 45, tags: ["daily"], perishable: true },
];

// scale: store size (demand multiplier). weekend: weekend demand vs weekdays.
// stock: [current, max] units per category. Each surging store is already
// below its 15% reorder buffer in the surging category (the surge drained it),
// so the transfer covers a real gap; the other stores hold surplus to send.
const STORES = [
  {
    name: "Koramangala Hub", coordinates: [77.6245, 12.9352], scale: 1.6, weekend: 1.35, sensitivity: "high",
    stock: { beverages: [120, 1500], snacks: [820, 1200], essentials: [900, 1300] },
  },
  {
    name: "Indiranagar Hub", coordinates: [77.6408, 12.9784], scale: 1.3, weekend: 1.3, sensitivity: "medium",
    stock: { beverages: [1050, 1500], snacks: [90, 1200], essentials: [880, 1300] },
  },
  {
    name: "HSR Layout Hub", coordinates: [77.6412, 12.9121], scale: 1.0, weekend: 1.15, sensitivity: "medium",
    stock: { beverages: [1320, 1500], snacks: [1010, 1200], essentials: [1100, 1300] },
  },
  {
    name: "Jayanagar Hub", coordinates: [77.5838, 12.925], scale: 0.9, weekend: 1.2, sensitivity: "medium",
    stock: { beverages: [1240, 1500], snacks: [990, 1200], essentials: [1150, 1300] },
  },
  {
    name: "Whitefield Hub", coordinates: [77.7499, 12.9698], scale: 1.1, weekend: 0.9, sensitivity: "medium",
    stock: { beverages: [1100, 1500], snacks: [930, 1200], essentials: [1020, 1300] },
  },
  {
    name: "Electronic City Hub", coordinates: [77.677, 12.8452], scale: 0.6, weekend: 0.8, sensitivity: "medium",
    stock: { beverages: [1180, 1500], snacks: [980, 1200], essentials: [110, 1300] },
  },
];

// Live surges at the end of the history, as extra units on top of normal
// demand in each listed hour: the largest of extraFactor × normal, sigmas ×
// the hour's normal random variation, and floor. Sized relative to the
// store's own normal level so they behave the same at any time of day.
//  - Koramangala: a sharp one-hour spike (confirmed by the latest hour).
//  - Indiranagar: a surge building over two hours.
//  - Electronic City: a smaller rise; each hour alone is borderline (~2.4σ),
//    so it is usually confirmed by the detector's two-hour check.
const LIVE_SURGES = [
  { store: "Koramangala Hub", category: "beverages", hoursAgo: [0], minutes: 45, extraFactor: 2.5, sigmas: 6, floor: 12, tags: ["match-night"] },
  { store: "Indiranagar Hub", category: "snacks", hoursAgo: [1, 0], minutes: 60, extraFactor: 1.2, sigmas: 3.5, floor: 6, tags: ["house-party"] },
  { store: "Electronic City Hub", category: "essentials", hoursAgo: [1, 0], minutes: 60, extraFactor: 0.7, sigmas: 2.4, floor: 4, tags: ["office-event"] },
];
// Matches the detector's noise model (engine/velocity.js calculateSurgeZScore).
const sigmaOf = (normal) => Math.sqrt((1 + Math.PI / 10) * Math.max(normal, 1));

const isWeekend = (date) => date.getDay() === 0 || date.getDay() === 6;
const pick = (list) => list[Math.floor(Math.random() * list.length)];

function poisson(lambda) {
  if (lambda <= 0) return 0;
  if (lambda > 60) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * gaussian()));
  const limit = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= Math.random();
  } while (p > limit);
  return k - 1;
}

function gaussian() {
  return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
}

/**
 * Hourly demand within ±15% of the expected level. Real hourly counts are
 * noisier (roughly Poisson), and at small stores that noise alone sometimes
 * passes the surge test, which is correct for the detector but would raise
 * alerts nobody planned in a demo. Here only LIVE_SURGES should fire.
 */
function normalHourUnits(lambda) {
  return Math.max(0, Math.round(lambda * (0.85 + 0.3 * Math.random())));
}

function expectedUnits(store, category, hourStart, sunny) {
  let units = BASE_RATE[category] * store.scale * DAILY_RHYTHM[hourStart.getHours()];
  if (isWeekend(hourStart)) units *= store.weekend;
  if (sunny && category === "beverages") units *= 1.25;
  return units;
}

/**
 * Turns per-category unit counts for one window into orders: lines of 1–3
 * units, grouped into baskets of 1–3 lines at random minutes in the window.
 */
function packOrders(areaId, unitsByCategory, windowStart, windowMs, { tags, sunny, productsByCategory }) {
  const lines = [];
  for (const [category, units] of Object.entries(unitsByCategory)) {
    let left = units;
    while (left > 0) {
      const qty = Math.min(left, 1 + Math.floor(Math.random() * 3));
      const product = pick(productsByCategory[category]);
      lines.push({ sku: product.sku, qty, category, price: product.unitPrice });
      left -= qty;
    }
  }
  for (let i = lines.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [lines[i], lines[j]] = [lines[j], lines[i]];
  }

  const orders = [];
  while (lines.length) {
    const basket = lines.splice(0, 1 + Math.floor(Math.random() * 3));
    orders.push({
      areaId,
      items: basket.map(({ sku, qty, category }) => ({ sku, qty, category })),
      totalAmount: basket.reduce((sum, l) => sum + l.qty * l.price, 0),
      status: "confirmed",
      eventTags: tags,
      // Strictly inside the window, never on its edges.
      placedAt: new Date(windowStart + 1000 + Math.floor(Math.random() * (windowMs - 2000))),
      metadata: sunny ? { weatherAtOrder: { condition: "Clear", tempC: 31 } } : {},
    });
  }
  return orders;
}

async function upsertStores(ownerId) {
  const areas = [];
  for (const store of STORES) {
    const categoryStock = Object.fromEntries(
      Object.entries(store.stock).map(([cat, [currentUnits, maxUnits]]) => [cat, { currentUnits, maxUnits }])
    );
    const maxUnits = Object.values(store.stock).reduce((s, [, max]) => s + max, 0);
    const currentUnits = Object.values(store.stock).reduce((s, [cur]) => s + cur, 0);
    const area = await Area.findOneAndUpdate(
      { ownerId, name: store.name },
      {
        $set: {
          ownerId,
          name: store.name,
          city: "Bengaluru",
          geo: { type: "Point", coordinates: store.coordinates },
          capacity: { maxUnits, currentUnits, reorderBufferPct: 15 },
          categoryStock,
          "config.surgeSensitivity": store.sensitivity,
        },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    );
    areas.push(area);
  }
  return areas;
}

async function clearStoreData(areaIds) {
  const alerts = await SurgeAlert.find({ areaId: { $in: areaIds } }, { _id: 1 }).lean();
  const alertIds = alerts.map((a) => a._id.toString());
  const [orders, alertsDel, recs] = await Promise.all([
    Order.deleteMany({ areaId: { $in: areaIds } }),
    SurgeAlert.deleteMany({ areaId: { $in: areaIds } }),
    Recommendation.deleteMany({
      $or: [{ alertId: { $in: alertIds } }, { targetAreaId: { $in: areaIds } }, { sourceAreaId: { $in: areaIds } }],
    }),
  ]);
  return { orders: orders.deletedCount, alerts: alertsDel.deletedCount, recommendations: recs.deletedCount };
}

function buildOrders(areas, productsByCategory, now) {
  const orders = [];
  const surgeExtra = new Map(); // `${areaId}|${hoursAgo}` -> [{ category, units, minutes, tags }]

  for (const area of areas) {
    const store = STORES.find((s) => s.name === area.name);
    const areaId = area._id.toString();

    for (let hoursAgo = HISTORY_DAYS * 24 - 1; hoursAgo >= 0; hoursAgo--) {
      const windowStart = now - (hoursAgo + 1) * HOUR;
      const startDate = new Date(windowStart);
      // Sunny afternoons lift beverages (and tag the orders with the weather).
      const sunny = startDate.getHours() >= 11 && startDate.getHours() <= 17 && Math.random() < 0.35;
      const units = {};
      for (const category of CATEGORIES) {
        units[category] = normalHourUnits(expectedUnits(store, category, startDate, sunny));
      }
      orders.push(...packOrders(areaId, units, windowStart, HOUR, { tags: ["demo"], sunny, productsByCategory }));

      for (const surge of LIVE_SURGES.filter((s) => s.store === store.name && s.hoursAgo.includes(hoursAgo))) {
        const normal = expectedUnits(store, surge.category, startDate, false);
        const extra = Math.round(Math.max(surge.extraFactor * normal, surge.sigmas * sigmaOf(normal), surge.floor));
        const windowMs = surge.minutes * 60 * 1000;
        const burstStart = now - hoursAgo * HOUR - windowMs; // the last `minutes` of that hour
        orders.push(
          ...packOrders(areaId, { [surge.category]: extra }, burstStart, windowMs, {
            tags: ["demo", ...surge.tags],
            sunny: false,
            productsByCategory,
          })
        );
        const key = `${store.name} · ${surge.category}`;
        surgeExtra.set(key, (surgeExtra.get(key) || 0) + extra);
      }
    }
  }
  return { orders, surgeExtra };
}

async function run() {
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is not set (server/.env)");
  await mongoose.connect(process.env.MONGO_URI);

  const user = await User.findOne({ email: EMAIL });
  if (!user) throw new Error(`No account with email ${EMAIL}. Sign up in the app (or run npm run seed) first.`);
  const ownerId = user._id.toString();
  console.log(`Loading demo data for ${user.name || EMAIL}`);

  // Shared product catalogue: create any missing SKUs, never overwrite existing ones.
  for (const product of PRODUCTS) {
    await Product.updateOne({ sku: product.sku }, { $setOnInsert: product }, { upsert: true });
  }
  const products = await Product.find({ sku: { $in: PRODUCTS.map((p) => p.sku) } }).lean();
  const productsByCategory = Object.fromEntries(CATEGORIES.map((c) => [c, products.filter((p) => p.category === c)]));

  const areas = await upsertStores(ownerId);
  const areaIds = areas.map((a) => a._id.toString());
  const cleared = await clearStoreData(areaIds);
  console.log(`Stores ready: ${areas.map((a) => a.name).join(", ")}`);
  console.log(`Cleared previous data: ${cleared.orders} orders, ${cleared.alerts} alerts, ${cleared.recommendations} transfer suggestions`);

  const now = Date.now();
  const { orders, surgeExtra } = buildOrders(areas, productsByCategory, now);
  for (let i = 0; i < orders.length; i += 5000) {
    await Order.insertMany(orders.slice(i, i + 5000), { ordered: false });
  }
  console.log(`Inserted ${orders.length.toLocaleString()} orders (${HISTORY_DAYS} days of history)`);
  for (const [key, units] of surgeExtra) console.log(`  live surge: ${key} (+${units} units)`);

  // Same pipeline the server runs: train the forecaster, then detect surges.
  // Detection opens alerts, and each alert's "surge.detected" hook creates a
  // transfer suggestion (with an ML forecast, since the model is trained here).
  require("../modules/recommendations/recommendation.service"); // registers the hook
  const demandForecastModel = require("../engine/ml/demandForecastModel");
  const surgeService = require("../modules/surges/surge.service");

  const status = await demandForecastModel.trainFromDatabase();
  console.log(`Forecast model trained on ${status.sampleCount} samples`);

  const alerts = await surgeService.runManualDetection({}, ownerId);
  const recs = await Recommendation.countDocuments({ targetAreaId: { $in: areaIds }, status: "suggested" });
  console.log(`Surge detection: ${alerts.length} alert(s) open, ${recs} transfer suggestion(s)`);
  for (const alert of alerts) {
    const area = areas.find((a) => a._id.toString() === alert.areaId.toString());
    console.log(`  ${area?.name} · ${alert.category}: +${Math.round(alert.surgePercentage)}% (${alert.severity})`);
  }

  await mongoose.disconnect();
  console.log("\nDone. Open the dashboard (sign in as the demo account) and click Retrain model");
  console.log("so the running server's model also learns from this data.");
}

if (require.main === module) {
  run().catch(async (err) => {
    console.error("Demo data failed:", err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}

// For offline checks of what the generated data makes the detector do.
module.exports = { STORES, LIVE_SURGES, PRODUCTS, CATEGORIES, buildOrders };
