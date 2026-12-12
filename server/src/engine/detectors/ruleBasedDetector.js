const AppError = require("../../middleware/AppError");
const { getActiveConfig, effectiveThreshold } = require("../../config/thresholds");
const {
  MIN_BASELINE_SAMPLES,
  calculateCurrentDemand,
  calculateBaselineDemand,
  calculateSurgePercentage,
  calculateSurgeZScore,
} = require("../velocity");

const STRATEGY_NAME = "rule_based_v2";

// A surge must be BOTH large (surge % >= threshold, the spec's rule) AND
// unlikely to be random noise (>= this many standard deviations above normal).
// The significance can come from the latest window alone or, for a surge that
// has been building, from the latest two windows together: at a small store
// one hour of +80% is indistinguishable from noise, two in a row usually isn't.
// Tuned with `npm run eval` on practice seeds (see eval/): with the weekend-
// aware baseline and the two-window check, z >= 2.5 gave the best balance.
// Overridable via config defaults.minZScore.
const DEFAULT_MIN_Z_SCORE = 2.5;
const SUSTAINED_WINDOWS = 2;

function deriveSeverity(surgePercentage, threshold) {
  const ratio = surgePercentage / threshold;

  if (ratio >= 2.5) return "critical";
  if (ratio >= 1.5) return "high";
  return "warning";
}

/**
 * @param {number} [params.weekendFactor] - weekend ÷ weekday demand for this
 *   store/category (engine/velocity.js computeWeekendFactors); 1 = no adjustment.
 *   Orders must cover the lookback days plus SUSTAINED_WINDOWS windows.
 */
async function detectSurge({ orders, area, category, sku, windowMinutes, referenceTime = new Date(), weekendFactor = 1 }) {
  const cfg = await getActiveConfig();
  const resolvedWindow = windowMinutes ?? cfg.defaults?.windowMinutes ?? 60;

  const { baseline, sampleSize } = calculateBaselineDemand({
    orders,
    category,
    sku,
    windowMinutes: resolvedWindow,
    referenceTime,
    weekendFactor,
  });

  if (sampleSize < MIN_BASELINE_SAMPLES || baseline === null || baseline === 0) {
    throw new AppError(
      "INSUFFICIENT_BASELINE",
      `Not enough baseline history for area ${area._id} / category ${category} to detect a surge`,
      422
    );
  }

  const currentDemand = calculateCurrentDemand({
    orders,
    category,
    sku,
    windowMinutes: resolvedWindow,
    referenceTime,
  });

  const surgePercentage = calculateSurgePercentage(currentDemand, baseline);
  const threshold = effectiveThreshold(cfg, area, category);
  const zScore = calculateSurgeZScore(currentDemand, baseline, sampleSize);
  const minZScore = cfg.defaults?.minZScore ?? DEFAULT_MIN_Z_SCORE;

  let confirmedBy = null;
  let sustainedZScore = null;
  if (surgePercentage >= threshold) {
    if (zScore >= minZScore) {
      confirmedBy = "latest_window";
    } else {
      // Not significant on its own: is it the continuation of a sustained rise?
      const longWindow = resolvedWindow * SUSTAINED_WINDOWS;
      const long = calculateBaselineDemand({ orders, category, sku, windowMinutes: longWindow, referenceTime, weekendFactor });
      if (long.baseline > 0) {
        const longCurrent = calculateCurrentDemand({ orders, category, sku, windowMinutes: longWindow, referenceTime });
        sustainedZScore = calculateSurgeZScore(longCurrent, long.baseline, long.sampleSize);
        if (calculateSurgePercentage(longCurrent, long.baseline) >= threshold && sustainedZScore >= minZScore) {
          confirmedBy = "sustained";
        }
      }
    }
  }
  const surgeDetected = confirmedBy !== null;

  return {
    areaId: area._id,
    category,
    sku: sku ?? null,
    baselineDemand: baseline,
    currentDemand,
    surgePercentage,
    zScore,
    sustainedZScore,
    confirmedBy,
    weekendFactor,
    minZScore,
    thresholdUsed: threshold,
    windowMinutes: resolvedWindow,
    severity: surgeDetected ? deriveSeverity(surgePercentage, threshold) : null,
    surgeDetected,
    detectorStrategy: STRATEGY_NAME,
  };
}

module.exports = {
  detectSurge,
  deriveSeverity,
  DEFAULT_MIN_Z_SCORE,
  SUSTAINED_WINDOWS,
  STRATEGY_NAME,
};