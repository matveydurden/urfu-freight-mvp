// Генератор трека поездки для тестов и демо: подъезд к погрузке → стоянка в геозоне → дорога
// (с окном «нет связи» посередине) → стоянка на выгрузке → отъезд. Детерминирован по seed.
import { destinationPoint, haversineMeters } from '../lib/geo.mjs';
import { uuidFrom } from '../lib/ids.mjs';

function rng(seed) {
  let s = (Number(seed) || 1) >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function lerp(a, b, t) {
  return { lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t };
}

/**
 * @param {object} o
 * @param {{lat,lon}} o.from, o.to — центры геозон погрузки/выгрузки
 * @param {number} o.radiusM
 * @param {number} o.loadingDwellMin, o.unloadingDwellMin — сколько стоять в зонах
 * @param {number} o.speedKmh — скорость в пути
 * @param {number} o.offlineFrom, o.offlineTo — доля пути (0..1), где нет связи
 * @param {number} o.endAt — время последней точки (мс); по умолчанию сейчас
 * @returns {{points: Array<{id, client_event_id, lat, lon, accuracy, speed, captured_at, ts, offline, phase}>, summary}}
 */
export function generateTrip(o = {}) {
  const r = rng(o.seed ?? 42);
  const from = o.from || { lat: 56.8389, lon: 60.6057 }; // Екатеринбург (условная база)
  const to = o.to || { lat: 55.1644, lon: 61.4368 }; // Челябинск
  const radiusM = o.radiusM ?? 500;
  const loadingDwellMin = o.loadingDwellMin ?? 300;
  const unloadingDwellMin = o.unloadingDwellMin ?? 150;
  const speedKmh = o.speedKmh ?? 60;
  const offlineFrom = o.offlineFrom ?? 0.35;
  const offlineTo = o.offlineTo ?? 0.6;
  const stepDriveMin = o.stepDriveMin ?? 3;
  const stepDwellMin = o.stepDwellMin ?? 5;
  const raw = [];
  let t = 0; // минуты от старта
  const push = (p, phase, offline = false) => raw.push({ ...p, t, phase, offline, accuracy: Math.round(8 + r() * 15), speed: phase === 'drive' || phase === 'approach' ? Math.round(speedKmh * (0.8 + r() * 0.3)) : 0 });
  const jitterInside = (c) => destinationPoint(c.lat, c.lon, r() * radiusM * 0.4, r() * 360);

  // подъезд: 4 км → центр
  const approachStart = destinationPoint(from.lat, from.lon, 4000, 300);
  for (let i = 0; i <= 4; i++) { push(lerp(approachStart, from, i / 5), 'approach'); t += 1; }
  // стоянка на погрузке
  const loadEnd = t + loadingDwellMin;
  while (t <= loadEnd) { push(jitterInside(from), 'loading'); t += stepDwellMin; }
  // дорога
  const distM = haversineMeters(from.lat, from.lon, to.lat, to.lon);
  const driveMin = Math.max(10, Math.round((distM / 1000 / speedKmh) * 60));
  const driveStart = t;
  for (let m = 0; m <= driveMin; m += stepDriveMin) {
    const frac = m / driveMin;
    t = driveStart + m;
    push(lerp(from, to, frac), 'drive', frac >= offlineFrom && frac <= offlineTo);
  }
  t += stepDriveMin;
  // стоянка на выгрузке
  const unloadEnd = t + unloadingDwellMin;
  while (t <= unloadEnd) { push(jitterInside(to), 'unloading'); t += stepDwellMin; }
  // отъезд
  for (let i = 1; i <= 3; i++) { push(destinationPoint(to.lat, to.lon, radiusM + 300 * i, 120), 'leave'); t += 1; }

  const endAt = o.endAt ?? Date.now();
  const startAt = endAt - raw[raw.length - 1].t * 60000;
  const points = raw.map((p, i) => {
    const ts = startAt + p.t * 60000;
    const id = uuidFrom(`sim:${o.seed ?? 42}:${startAt}:${i}`);
    return { id, client_event_id: id, lat: +p.lat.toFixed(6), lon: +p.lon.toFixed(6), accuracy: p.accuracy, speed: p.speed, ts, captured_at: new Date(ts).toISOString(), offline: p.offline, phase: p.phase, sim: true };
  });
  return {
    points,
    summary: {
      startAt: new Date(startAt).toISOString(),
      endAt: new Date(endAt).toISOString(),
      distanceKm: Math.round(distM / 100) / 10,
      loadingDwellMin,
      unloadingDwellMin,
      offlinePoints: points.filter((p) => p.offline).length,
      totalPoints: points.length,
    },
  };
}
