// Пробег по дорогам: OSRM (свой сервер с картой ПФО/УрФО) или Яндекс Distance Matrix (mode=truck).
// Любая ошибка/таймаут → локальный fallback (гаверсинус × коэффициент дорог между регионами УрФО).
// ROUTE_PROVIDER=local|osrm|yandex; OSRM_URL; YANDEX_ROUTING_KEY.
import { localRouteKm } from '../geo.mjs';

export function createOsrmRouter({ url, fetchImpl = fetch, timeoutMs = 4000 }) {
  if (!url) throw new Error('OSRM_URL не задан');
  return {
    name: 'osrm',
    async distance(from, to) {
      const u = `${url.replace(/\/$/, '')}/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}?overview=false`;
      const res = await fetchImpl(u, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
      const j = await res.json();
      const m = j?.routes?.[0]?.distance;
      if (j.code !== 'Ok' || !Number.isFinite(m)) throw new Error(`OSRM: ${j.code || 'нет маршрута'}`);
      return { distance_km: Math.round(m / 100) / 10, provider: 'osrm', notes: [] };
    },
  };
}

export function createYandexRouter({ apiKey, fetchImpl = fetch, timeoutMs = 4000 }) {
  if (!apiKey) throw new Error('YANDEX_ROUTING_KEY не задан');
  return {
    name: 'yandex',
    async distance(from, to) {
      const u = `https://api.routing.yandex.net/v2/distancematrix?origins=${from.lat},${from.lon}&destinations=${to.lat},${to.lon}&mode=truck&apikey=${encodeURIComponent(apiKey)}`;
      const res = await fetchImpl(u, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`Яндекс HTTP ${res.status}`);
      const el = (await res.json())?.rows?.[0]?.elements?.[0];
      if (!el || el.status !== 'OK') throw new Error(`Яндекс: ${el?.status || 'нет маршрута'}`);
      return { distance_km: Math.round(el.distance.value / 100) / 10, provider: 'yandex', notes: [] };
    },
  };
}

/** Роутер с обязательным fallback: возвращает пробег всегда (если города есть в справочнике). */
export function createRouter(env = {}, { log, roadTable, fetchImpl } = {}) {
  const want = String(env.ROUTE_PROVIDER || 'local').toLowerCase();
  let remote = null;
  try {
    if (want === 'osrm') remote = createOsrmRouter({ url: env.OSRM_URL, fetchImpl });
    if (want === 'yandex') remote = createYandexRouter({ apiKey: env.YANDEX_ROUTING_KEY, fetchImpl });
  } catch (e) {
    log?.warn?.(`pricing: ${e.message} — пробег считается локально`);
  }
  return {
    name: remote ? remote.name : 'local',
    mode: remote ? 'real' : 'mock',
    async distance(from, to, table = roadTable) {
      const local = localRouteKm(from, to, table);
      if (!remote || from.id === to.id) return local;
      try {
        const r = await remote.distance(from, to);
        return { ...r, air_km: local.air_km, coefficient: Math.round((r.distance_km / (local.air_km || 1)) * 1000) / 1000, notes: local.notes };
      } catch (e) {
        log?.warn?.(`pricing: ${remote.name} недоступен (${e.message}) — fallback на локальный расчёт`);
        return { ...local, notes: [...local.notes, `${remote.name} недоступен — локальная оценка`], fallback: true };
      }
    },
  };
}
