// Геометрия без PostGIS: сфера WGS84 со средним радиусом Земли.
// Для расстояний до сотен километров погрешность haversine относительно эллипсоида < 0,5 %,
// для геозон радиусом 100–2000 м это единицы метров — меньше погрешности GPS телефона (5–30 м).

export const EARTH_RADIUS_M = 6371008.8;
const RAD = Math.PI / 180;

export function isValidCoord(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

/** Расстояние по большому кругу (метры). */
export function haversineMeters(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * RAD;
  const dLon = (lon2 - lon1) * RAD;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Ограничивающий прямоугольник круга — дешёвый префильтр в SQL
 * (WHERE lat BETWEEN ... AND lon BETWEEN ...) перед точной проверкой haversine в коде.
 */
export function boundingBox(lat, lon, radiusM) {
  const dLat = (radiusM / EARTH_RADIUS_M) / RAD;
  const cos = Math.max(Math.cos(lat * RAD), 1e-6);
  const dLon = (radiusM / (EARTH_RADIUS_M * cos)) / RAD;
  return { minLat: lat - dLat, maxLat: lat + dLat, minLon: lon - dLon, maxLon: lon + dLon };
}

/** Точка на расстоянии distM по азимуту bearingDeg (для симулятора и тестов границ). */
export function destinationPoint(lat, lon, distM, bearingDeg) {
  const d = distM / EARTH_RADIUS_M;
  const br = bearingDeg * RAD;
  const p1 = lat * RAD;
  const l1 = lon * RAD;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(br));
  const l2 = l1 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return { lat: p2 / RAD, lon: ((l2 / RAD + 540) % 360) - 180 };
}
