const areaRepository = require("../../modules/areas/area.repository");
const { fetchCurrentWeather, deriveWeatherImpact } = require("./weatherEnricher");
const { deriveFestivalImpacts } = require("./festivalEnricher");

function mergeImpacts(weatherImpact, festivalImpacts) {
  const merged = {};

  if (weatherImpact) {
    merged[weatherImpact.category] = { multiplier: weatherImpact.multiplier, source: "weather" };
  }

  for (const fi of festivalImpacts) {
    const existing = merged[fi.category];
    if (!existing || fi.multiplier > existing.multiplier) {
      merged[fi.category] = { multiplier: fi.multiplier, source: "festival", festivalName: fi.festivalName };
    }
  }

  return merged;
}

async function recalibrateArea(area) {
  const weather = await fetchCurrentWeather(area);
  const weatherImpact = deriveWeatherImpact(weather);
  const festivalImpacts = await deriveFestivalImpacts(area.city);

  const categoryMultipliers = mergeImpacts(weatherImpact, festivalImpacts);

  const updatedArea = await areaRepository.updateById(area._id, {
    metadata: {
      ...area.metadata,
      enrichment: {
        categoryMultipliers,
        weather,
        updatedAt: new Date(),
      },
    },
  });

  return updatedArea;
}

async function recalibrateAllAreas() {
  const areas = await areaRepository.findAll({});
  const results = [];
  for (const area of areas) {
    const updated = await recalibrateArea(area);
    results.push(updated);
  }
  return results;
}

module.exports = { recalibrateArea, recalibrateAllAreas, mergeImpacts };