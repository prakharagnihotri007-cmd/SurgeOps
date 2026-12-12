const MIN_BASELINE_SAMPLES = 3;
// History used for weekend-vs-weekday demand ratios (computeWeekendFactors).
const WEEKEND_PROFILE_DAYS = 14;

function sumQtyForCategory(orders, category, sku) {
  let total = 0;
  for (const order of orders) {
    for (const item of order.items) {
      if (item.category !== category) continue;
      if (sku && item.sku !== sku) continue;
      total += item.qty;
    }
  }
  return total;
}

function getWindowBounds(referenceTime, windowMinutes, daysAgo = 0) {
  const windowMs = windowMinutes * 60 * 1000;
  const end = new Date(referenceTime.getTime() - daysAgo * 24 * 60 * 60 * 1000);
  const start = new Date(end.getTime() - windowMs);
  return { start, end };
}

function filterOrdersInWindow(orders, start, end) {
  return orders.filter((o) => o.placedAt >= start && o.placedAt < end);
}

function median(nums) {
  if (nums.length === 0) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function calculateCurrentDemand({ orders, category, sku, windowMinutes, referenceTime = new Date() }) {
  const { start, end } = getWindowBounds(referenceTime, windowMinutes, 0);
  const windowOrders = filterOrdersInWindow(orders, start, end);
  return sumQtyForCategory(windowOrders, category, sku);
}

function isWeekend(date) {
  const day = date.getDay();
  return day === 0 || day === 6;
}

/**
 * Median demand in the same window over the previous `lookbackDays` days.
 *
 * `weekendFactor` (weekend demand ÷ weekday demand for this store/category,
 * see computeWeekendFactors) puts every day on the same footing first:
 * a Saturday compared against Mon–Fri would otherwise look like a +25% "surge"
 * every week. Each past day is converted to the current day's type, so a
 * weekday sample counts ×factor on a weekend and a weekend sample ÷factor on a
 * weekday. With the default factor of 1 this is the plain median.
 */
function calculateBaselineDemand({
  orders,
  category,
  sku,
  windowMinutes,
  referenceTime = new Date(),
  lookbackDays = 5,
  weekendFactor = 1,
}) {
  const weight = (date) => (isWeekend(date) ? weekendFactor : 1);
  const currentWeight = weight(getWindowBounds(referenceTime, windowMinutes, 0).start);

  const samples = [];
  const adjusted = [];
  for (let day = 1; day <= lookbackDays; day++) {
    const { start, end } = getWindowBounds(referenceTime, windowMinutes, day);
    const windowOrders = filterOrdersInWindow(orders, start, end);
    const qty = sumQtyForCategory(windowOrders, category, sku);
    samples.push(qty);
    adjusted.push((qty * currentWeight) / weight(start));
  }
  return { baseline: median(adjusted), sampleSize: samples.length, samples };
}

/**
 * Weekend-vs-weekday demand ratio per category, from complete days of
 * history: average units on a weekend day ÷ average units on a weekday.
 * Returns {} until there is at least one weekend day and two weekdays to
 * compare, and clamps to [0.5, 2] so a thin or odd history can't distort the
 * baseline much. Days with no orders count as zero demand, except before the
 * store's first order (that history doesn't exist). A first day that starts
 * inside the window is skipped as probably partial.
 */
function computeWeekendFactors(orders, { referenceTime = new Date(), days = WEEKEND_PROFILE_DAYS } = {}) {
  const today = new Date(referenceTime);
  today.setHours(0, 0, 0, 0);
  const from = new Date(today);
  from.setDate(from.getDate() - days);

  const dayTotals = new Map(); // local midnight (ms) -> Map(category -> qty)
  let firstDay = Infinity;
  for (const order of orders) {
    const placedAt = new Date(order.placedAt);
    if (placedAt < from || placedAt >= today) continue;
    const day = new Date(placedAt);
    day.setHours(0, 0, 0, 0);
    const key = day.getTime();
    if (key < firstDay) firstDay = key;
    let totals = dayTotals.get(key);
    if (!totals) dayTotals.set(key, (totals = new Map()));
    for (const item of order.items) totals.set(item.category, (totals.get(item.category) || 0) + item.qty);
  }
  if (firstDay === Infinity) return {};

  const startDay = new Date(firstDay);
  if (firstDay > from.getTime()) startDay.setDate(startDay.getDate() + 1);

  let weekendDays = 0;
  let weekdays = 0;
  const sums = {};
  for (const day = startDay; day < today; day.setDate(day.getDate() + 1)) {
    const weekend = isWeekend(day);
    if (weekend) weekendDays++;
    else weekdays++;
    for (const [category, qty] of dayTotals.get(day.getTime()) || []) {
      const sum = (sums[category] ||= { weekend: 0, weekday: 0 });
      if (weekend) sum.weekend += qty;
      else sum.weekday += qty;
    }
  }
  if (weekendDays < 1 || weekdays < 2) return {};

  const factors = {};
  for (const [category, sum] of Object.entries(sums)) {
    const weekdayAvg = sum.weekday / weekdays;
    if (weekdayAvg <= 0) continue;
    const ratio = sum.weekend / weekendDays / weekdayAvg;
    factors[category] = Math.round(Math.min(2, Math.max(0.5, ratio)) * 1000) / 1000;
  }
  return factors;
}

function calculateSurgePercentage(currentDemand, baselineDemand) {
  if (baselineDemand === 0 || baselineDemand === null) return null;
  return ((currentDemand - baselineDemand) / baselineDemand) * 100;
}

/**
 * How many standard deviations current demand sits above the baseline, if
 * hourly unit counts are Poisson-like (variance ≈ mean). A percentage alone
 * can't tell a real surge from noise: at 2 units/hour, 3 units is "+50%" and
 * happens all the time by chance; at 40 units/hour, 60 units almost never does.
 * The baseline is itself a median of `sampleSize` noisy days, which adds
 * roughly π/(2n) of extra variance, so the denominator is inflated by that.
 * The baseline is floored at 1 so near-empty hours don't produce huge scores.
 */
function calculateSurgeZScore(currentDemand, baselineDemand, sampleSize = 5) {
  if (baselineDemand === null || baselineDemand === undefined) return null;
  const inflation = 1 + Math.PI / (2 * Math.max(1, sampleSize));
  return (currentDemand - baselineDemand) / Math.sqrt(inflation * Math.max(baselineDemand, 1));
}

module.exports = {
  MIN_BASELINE_SAMPLES,
  WEEKEND_PROFILE_DAYS,
  calculateCurrentDemand,
  calculateBaselineDemand,
  calculateSurgePercentage,
  calculateSurgeZScore,
  computeWeekendFactors,
  isWeekend,
};