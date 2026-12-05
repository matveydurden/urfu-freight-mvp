// GPS-трекинг: watchPosition → фильтр (точность, шаг по времени/расстоянию) → буфер → пачка в офлайн-очередь.
// Ограничение PWA: в фоне (экран выключен, вкладка свёрнута) браузер может приостановить геолокацию —
// поэтому стоянки досчитываются на сервере по точкам до/после паузы, а для точного фона нужен нативный клиент (V1).

const R = 6371008.8;
const rad = Math.PI / 180;
export function distM(a, b) {
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const GPS_DEFAULTS = { maxAccuracyM: 150, minIntervalMs: 30_000, minDistanceM: 40, stillIntervalMs: 5 * 60_000, flushEvery: 10, flushMs: 60_000 };

/** Чистое решение: брать ли точку в трек. */
export function shouldKeep(prev, p, o = GPS_DEFAULTS) {
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) return false;
  if (Number.isFinite(p.accuracy) && p.accuracy > o.maxAccuracyM) return false;
  if (!prev) return true;
  const dt = p.ts - prev.ts;
  if (dt < 0) return false;
  if (dt >= o.stillIntervalMs) return true; // стоим — всё равно точка раз в 5 мин (нужна для таймера простоя)
  return dt >= o.minIntervalMs && distM(prev, p) >= o.minDistanceM;
}

export function createTracker({ onFlush, onPoint, onError, uuid, opts = {} }) {
  const o = { ...GPS_DEFAULTS, ...opts };
  let watchId = null;
  let buffer = [];
  let last = null;
  let timer = null;
  let orderId = null;

  const flush = async (forOrder = orderId) => {
    if (!buffer.length || !forOrder) return;
    const points = buffer;
    buffer = [];
    await onFlush(forOrder, points);
  };
  const halt = () => {
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    clearInterval(timer);
    const prev = orderId;
    orderId = null;
    return flush(prev); // точки прежнего рейса — в очередь прежнего рейса
  };

  return {
    get active() { return watchId !== null; },
    get orderId() { return orderId; },
    get buffered() { return buffer.length; },
    get last() { return last; },
    start(id) {
      if (watchId !== null && orderId === id) return true;
      halt();
      if (!('geolocation' in navigator)) { onError?.('Геолокация недоступна в этом браузере'); return false; }
      orderId = id;
      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          const p = { id: uuid(), lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: Math.round(pos.coords.accuracy), speed: pos.coords.speed != null ? Math.round(pos.coords.speed * 3.6) : undefined, heading: pos.coords.heading ?? undefined, ts: pos.timestamp || Date.now() };
          if (!shouldKeep(last, p, o)) return;
          last = p;
          buffer.push(p);
          onPoint?.(p, buffer.length);
          if (buffer.length >= o.flushEvery) flush();
        },
        (err) => onError?.(err.code === 1 ? 'Нет доступа к геолокации — разрешите в настройках' : 'GPS: нет сигнала'),
        { enableHighAccuracy: true, maximumAge: 10_000, timeout: 60_000 },
      );
      timer = setInterval(flush, o.flushMs);
      return true;
    },
    async stop() { await halt(); },
    flush: () => flush(),
    /** Разовая текущая позиция (для статуса/фото), не дольше timeoutMs. */
    current(timeoutMs = 4000) {
      if (last && Date.now() - last.ts < 120_000) return Promise.resolve(last);
      return new Promise((resolve) => {
        if (!('geolocation' in navigator)) return resolve(null);
        navigator.geolocation.getCurrentPosition(
          (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: Math.round(pos.coords.accuracy), ts: pos.timestamp }),
          () => resolve(null),
          { enableHighAccuracy: true, maximumAge: 60_000, timeout: timeoutMs },
        );
      });
    },
  };
}
