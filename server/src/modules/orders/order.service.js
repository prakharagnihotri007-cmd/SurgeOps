/**
 * order.service.js
 * All business logic + validation for orders.
 *
 * Per doc §3.3: the detection pipeline runs asynchronously AFTER order
 * creation so POST /orders stays fast. We fire the "order.created" hook
 * without awaiting it fully blocking the response — Person B's engine
 * registers its handler on this same hook (see middleware/hooks/registry.js)
 * without ever needing to touch this file.
 */

const orderRepository = require("./order.repository");
const productRepository = require("../products/product.repository");
const areaService = require("../areas/area.service");
const AppError = require("../../middleware/AppError");
const hooks = require("../../middleware/hooks/registry");
const {
  buildBurst,
  buildBaseline,
  MAX_ORDERS,
  MAX_DURATION_MINUTES,
  BASELINE_LOOKBACK_DAYS,
} = require("./orderSimulator");

function validateItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new AppError("VALIDATION_ERROR", "items must be a non-empty array", 400);
  }
  for (const item of items) {
    if (!item.sku || !item.qty || !item.category) {
      throw new AppError(
        "VALIDATION_ERROR",
        "each item requires sku, qty, and category",
        400
      );
    }
  }
}

// Priced server-side from the product catalog — never trust a client-supplied total.
async function computeTotalAmount(items) {
  const products = await productRepository.findBySkus(items.map((i) => i.sku));
  const priceBySku = new Map(products.map((p) => [p.sku, p.unitPrice ?? 0]));
  return items.reduce((total, item) => total + (priceBySku.get(item.sku) ?? 0) * item.qty, 0);
}

async function createOrder(payload, ownerId) {
  const { areaId, items } = payload;

  if (!areaId) {
    throw new AppError("VALIDATION_ERROR", "areaId is required", 400);
  }
  validateItems(items);

  // Confirms the target area actually belongs to whoever's posting this order —
  // without it, any account could write orders into another account's store.
  await areaService.getAreaById(areaId, ownerId);

  const totalAmount = await computeTotalAmount(items);
  const order = await orderRepository.create({ ...payload, totalAmount });

  // Fire-and-forget: don't block the HTTP response on detection/engine work.
  // Person B's surge engine registers a handler on "order.created" — this
  // line never needs to change when that engine is built.
  hooks.run("post", "order.created", { order });

  return order;
}

/**
 * Simulate a burst of realistic traffic hitting one dark store, then run
 * detection once over the result.
 *
 * This replaces the old client-side approach of POSTing the *same* basket N
 * times: that produced N identical orders all stamped at the same instant (and
 * N HTTP round-trips plus N detection sweeps). Real demand arrives as many
 * different baskets spread over a window, which is both what the surge detector
 * is designed to read and what makes the resulting numbers believable.
 */
async function simulateBurst(payload, ownerId) {
  const { areaId, category, orders, durationMinutes, eventTags } = payload;

  if (!areaId) {
    throw new AppError("VALIDATION_ERROR", "areaId is required", 400);
  }

  const count = Number(orders);
  const window = Number(durationMinutes);
  if (!Number.isFinite(count) || count < 1 || count > MAX_ORDERS) {
    throw new AppError("VALIDATION_ERROR", `orders must be between 1 and ${MAX_ORDERS}`, 400);
  }
  if (!Number.isFinite(window) || window < 1 || window > MAX_DURATION_MINUTES) {
    throw new AppError(
      "VALIDATION_ERROR",
      `durationMinutes must be between 1 and ${MAX_DURATION_MINUTES}`,
      400
    );
  }

  // Confirms the target store belongs to whoever is asking.
  const area = await areaService.getAreaById(areaId, ownerId);

  const { items: products } = await productRepository.findAll({}, { page: 1, limit: 200 });
  if (products.length === 0) {
    throw new AppError("VALIDATION_ERROR", "No products in the catalog to simulate orders from", 400);
  }

  const tags = Array.isArray(eventTags) ? eventTags : [];
  const areaIdStr = area._id.toString();

  const generated = buildBurst({
    areaId: areaIdStr,
    products,
    focusCategory: category,
    orders: count,
    durationMinutes: window,
    eventTags: tags,
  });

  // Optionally lay down ordinary trading on the previous days first, so the
  // detector has a real baseline to compare the burst against. Only for a
  // store with no orders (in this category) over those days: adding it to a
  // store that already trades would inflate its normal level for good.
  let addHistory = false;
  if (payload.includeBaseline) {
    const burstStart = new Date(Date.now() - window * 60 * 1000);
    const historyFrom = new Date(burstStart.getTime() - BASELINE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
    addHistory = !(await orderRepository.hasOrdersBetween(areaIdStr, historyFrom, burstStart, category));
  }
  if (addHistory) {
    generated.push(
      ...buildBaseline({
        areaId: areaIdStr,
        products,
        focusCategory: category,
        orders: count,
        durationMinutes: window,
        eventTags: tags,
      })
    );
  }

  // Price server-side from the catalog, same rule as a real order.
  const priceBySku = new Map(products.map((p) => [p.sku, p.unitPrice ?? 0]));
  const priced = generated.map((order) => ({
    ...order,
    totalAmount: order.items.reduce((sum, i) => sum + (priceBySku.get(i.sku) ?? 0) * i.qty, 0),
  }));

  const created = await orderRepository.createMany(priced);

  // One detection sweep over the whole burst rather than one per order.
  const surgeService = require("../surges/surge.service");
  const alerts = await surgeService.runManualDetection({ areaId }, ownerId);

  const burstOrders = priced.filter((o) => !o.eventTags.includes("baseline"));
  const totalUnits = burstOrders.reduce(
    (sum, o) => sum + o.items.reduce((s, i) => s + i.qty, 0),
    0
  );

  return {
    ordersCreated: burstOrders.length,
    baselineOrdersCreated: created.length - burstOrders.length,
    totalUnits,
    focusCategory: category ?? null,
    durationMinutes: window,
    alertsCreated: alerts.length,
  };
}

async function getOrderById(id, ownerId) {
  const order = await orderRepository.findById(id);
  if (!order) {
    throw new AppError("NOT_FOUND", "Order not found", 404);
  }
  // getAreaById throws NOT_FOUND itself if the order's area isn't owned by this account.
  await areaService.getAreaById(order.areaId, ownerId);
  return order;
}

async function listOrders(query, ownerId) {
  const { areaId, from, to, tag, status } = query;

  if (areaId) {
    // A specific area was requested — confirm it's actually theirs.
    await areaService.getAreaById(areaId, ownerId);
    return orderRepository.findAll({ areaId, from, to, tag, status });
  }

  const ownedAreaIds = await areaService.getOwnedAreaIds(ownerId);
  if (ownedAreaIds.length === 0) return [];
  return orderRepository.findAll({ areaId: ownedAreaIds, from, to, tag, status });
}

module.exports = {
  createOrder,
  simulateBurst,
  getOrderById,
  listOrders,
};