// Справочник УрФО: регионы, города (центры) с координатами, коэффициенты «дорога/прямая» между регионами.
// Тот же набор засевается в БД миграцией 020_pricing_catalog.sql (pricing_regions, pricing_cities,
// pricing_road_coefficients) — тест сверяет, что константы и SQL не разошлись.

export const REGIONS = [
  { code: '66', name: 'Свердловская область', center: 'ekb' },
  { code: '74', name: 'Челябинская область', center: 'chel' },
  { code: '45', name: 'Курганская область', center: 'kurgan' },
  { code: '72', name: 'Тюменская область', center: 'tyumen' },
  { code: '86', name: 'Ханты-Мансийский АО — Югра', center: 'hmao' },
  { code: '89', name: 'Ямало-Ненецкий АО', center: 'salekhard' },
];

// seasonal: нет круглогодичной автодороги (зимник/паром) — расчёт ориентировочный.
export const CITIES = [
  { id: 'ekb', name: 'Екатеринбург', region: '66', lat: 56.8389, lon: 60.6057, center: true },
  { id: 'ntagil', name: 'Нижний Тагил', region: '66', lat: 57.9101, lon: 59.9813 },
  { id: 'kamensk', name: 'Каменск-Уральский', region: '66', lat: 56.4149, lon: 61.9189 },
  { id: 'pervouralsk', name: 'Первоуральск', region: '66', lat: 56.9054, lon: 59.9433 },
  { id: 'vpyshma', name: 'Верхняя Пышма', region: '66', lat: 56.9758, lon: 60.565 },
  { id: 'serov', name: 'Серов', region: '66', lat: 59.6034, lon: 60.5753 },
  { id: 'chel', name: 'Челябинск', region: '74', lat: 55.1644, lon: 61.4368, center: true },
  { id: 'magnitogorsk', name: 'Магнитогорск', region: '74', lat: 53.4072, lon: 58.9791 },
  { id: 'zlatoust', name: 'Златоуст', region: '74', lat: 55.1711, lon: 59.6508 },
  { id: 'miass', name: 'Миасс', region: '74', lat: 55.0456, lon: 60.1077 },
  { id: 'kopeysk', name: 'Копейск', region: '74', lat: 55.1166, lon: 61.6255 },
  { id: 'kurgan', name: 'Курган', region: '45', lat: 55.441, lon: 65.3411, center: true },
  { id: 'shadrinsk', name: 'Шадринск', region: '45', lat: 56.087, lon: 63.6331 },
  { id: 'tyumen', name: 'Тюмень', region: '72', lat: 57.153, lon: 65.5343, center: true },
  { id: 'tobolsk', name: 'Тобольск', region: '72', lat: 58.2015, lon: 68.2536 },
  { id: 'ishim', name: 'Ишим', region: '72', lat: 56.1129, lon: 69.4902 },
  { id: 'hmao', name: 'Ханты-Мансийск', region: '86', lat: 61.0042, lon: 69.0019, center: true },
  { id: 'surgut', name: 'Сургут', region: '86', lat: 61.254, lon: 73.3962 },
  { id: 'nvartovsk', name: 'Нижневартовск', region: '86', lat: 60.9344, lon: 76.5531 },
  { id: 'nefteyugansk', name: 'Нефтеюганск', region: '86', lat: 61.0998, lon: 72.6035 },
  { id: 'salekhard', name: 'Салехард', region: '89', lat: 66.5299, lon: 66.6136, center: true, seasonal: true },
  { id: 'nurengoy', name: 'Новый Уренгой', region: '89', lat: 66.0833, lon: 76.6333 },
  { id: 'noyabrsk', name: 'Ноябрьск', region: '89', lat: 63.2018, lon: 75.451 },
];

// Отношение длины автодороги к расстоянию по прямой между регионами (оценка по основным трассам:
// Р-351, М-5, Р-254, Р-402, Р-404; на север — через Тюмень и Тобольск).
export const ROAD_COEFFICIENTS = [
  ['66', '66', 1.15], ['66', '74', 1.1], ['66', '45', 1.13], ['66', '72', 1.08], ['66', '86', 1.55], ['66', '89', 1.7],
  ['74', '74', 1.15], ['74', '45', 1.12], ['74', '72', 1.17], ['74', '86', 1.55], ['74', '89', 1.7],
  ['45', '45', 1.15], ['45', '72', 1.12], ['45', '86', 1.4], ['45', '89', 1.6],
  ['72', '72', 1.2], ['72', '86', 1.3], ['72', '89', 1.5],
  ['86', '86', 1.25], ['86', '89', 1.3],
  ['89', '89', 1.3],
];
export const DEFAULT_ROAD_COEFFICIENT = 1.25;
export const SEASONAL_SURCHARGE = 1.15;
/** Городской рейс (погрузка и выгрузка в одном городе): условный пробег. */
export const CITY_TRIP_KM = 30;

const RAD = Math.PI / 180;
export function haversineKm(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * RAD;
  const dLon = (lon2 - lon1) * RAD;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function cityById(id, cities = CITIES) {
  return cities.find((c) => c.id === id) || null;
}

export function roadCoefficient(regionA, regionB, table = ROAD_COEFFICIENTS) {
  const row = table.find(([a, b]) => (a === regionA && b === regionB) || (a === regionB && b === regionA));
  return row ? row[2] : DEFAULT_ROAD_COEFFICIENT;
}

/** Локальный расчёт пробега: гаверсинус × коэффициент дорог; сезонные дороги — с надбавкой. */
export function localRouteKm(from, to, table = ROAD_COEFFICIENTS) {
  if (!from || !to) throw Object.assign(new Error('Город не найден в справочнике УрФО'), { statusCode: 400 });
  if (from.id === to.id) {
    return { distance_km: CITY_TRIP_KM, air_km: 0, coefficient: 1, provider: 'local', notes: ['Городской рейс: условный пробег 30 км'] };
  }
  const air = haversineKm(from.lat, from.lon, to.lat, to.lon);
  let k = roadCoefficient(from.region, to.region, table);
  const notes = [];
  if (from.seasonal || to.seasonal) {
    k *= SEASONAL_SURCHARGE;
    notes.push('Нет круглогодичной автодороги (зимник/паром) — расчёт ориентировочный');
  }
  return { distance_km: Math.round(air * k * 10) / 10, air_km: Math.round(air * 10) / 10, coefficient: Math.round(k * 1000) / 1000, provider: 'local', notes };
}
