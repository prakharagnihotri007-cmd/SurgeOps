const Festival = require("./festival.model");

async function create(data) {
  return Festival.create(data);
}

// Festivals start counting this many days early (pre-festival demand).
const FESTIVAL_LOOKAHEAD_DAYS = 3;

async function findActiveOrUpcoming(city, referenceDate, lookaheadDays = FESTIVAL_LOOKAHEAD_DAYS) {
  const lookaheadEnd = new Date(referenceDate.getTime() + lookaheadDays * 24 * 60 * 60 * 1000);
  return Festival.find({
    city,
    startDate: { $lte: lookaheadEnd },
    endDate: { $gte: referenceDate },
  });
}

async function findAll(filters = {}) {
  const query = {};
  if (filters.city) query.city = filters.city;
  return Festival.find(query).sort({ startDate: 1 });
}

module.exports = { create, findActiveOrUpcoming, findAll, FESTIVAL_LOOKAHEAD_DAYS };