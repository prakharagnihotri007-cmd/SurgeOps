/**
 * order.repository.js
 * ONLY this file touches Mongoose/MongoDB for the orders module.
 */

const Order = require("./order.model");

async function create(data) {
  return Order.create(data);
}

/**
 * Just what demand profiling needs (time + line items) for one area since
 * `from`, as plain objects: a 14-day scan stays cheap.
 */
async function findForDemandProfile(areaId, from) {
  return Order.find({ areaId, placedAt: { $gte: from } }, { placedAt: 1, items: 1 }).lean();
}

/** Whether the area has any order in [from, to), optionally with a line in `category`. */
async function hasOrdersBetween(areaId, from, to, category) {
  const query = { areaId, placedAt: { $gte: from, $lt: to } };
  if (category) query["items.category"] = category;
  return (await Order.exists(query)) !== null;
}

/** Bulk insert — one round-trip for a whole simulated burst. */
async function createMany(docs) {
  if (!docs.length) return [];
  return Order.insertMany(docs);
}

async function findById(id) {
  return Order.findById(id);
}

/**
 * @param {object} filters - { areaId (string or array), from, to, tag, status }
 */
async function findAll(filters = {}) {
  const query = {};

  if (filters.areaId) {
    query.areaId = Array.isArray(filters.areaId) ? { $in: filters.areaId } : filters.areaId;
  }
  if (filters.tag) query.eventTags = filters.tag;
  if (filters.status) query.status = filters.status;

  if (filters.from || filters.to) {
    query.placedAt = {};
    if (filters.from) query.placedAt.$gte = new Date(filters.from);
    if (filters.to) query.placedAt.$lte = new Date(filters.to);
  }

  return Order.find(query).sort({ placedAt: -1 });
}

module.exports = {
  findForDemandProfile,
  hasOrdersBetween,
  create,
  createMany,
  findById,
  findAll,
};