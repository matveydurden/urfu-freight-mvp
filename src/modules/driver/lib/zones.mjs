// Геозоны «круг»: вход/выход по трекy с гистерезисом и склейкой коротких выездов.
// Функции чистые: результат зависит только от набора точек, а не от порядка их прихода на сервер.
// Поэтому после обрыва связи (точки пришли пачкой и вперемешку) интервалы пересчитываются заново
// и получаются те же, что и при живой связи.
import { haversineMeters } from './geo.mjs';

export const DEFAULT_ZONE_OPTS = Object.freeze({
  hysteresisM: 50, // выход засчитывается только дальше radius + hysteresis — гасит дребезг GPS на границе
  maxAccuracyM: 150, // точки с худшей точностью игнорируются
  mergeGapMs: 10 * 60 * 1000, // выезд короче 10 мин (переставить машину, дребезг) не прерывает простой
  maxGapMs: 30 * 60 * 1000, // разрыв трека длиннее 30 мин не оплачивается «вслепую»
});

/** Положение точки относительно круга: 'in' | 'out' | 'edge' (полоса гистерезиса). */
export function classifyPoint(point, zone, hysteresisM = DEFAULT_ZONE_OPTS.hysteresisM) {
  const d = haversineMeters(point.lat, point.lon, zone.lat, zone.lon);
  if (d <= zone.radiusM) return 'in';
  if (d > zone.radiusM + hysteresisM) return 'out';
  return 'edge';
}

export function sortTrack(points) {
  return points
    .filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon) && Number.isFinite(p.ts))
    .slice()
    .sort((a, b) => a.ts - b.ts);
}

/**
 * Визиты в одну зону.
 * enteredAt — время первой точки внутри круга; exitedAt — время первой точки за полосой гистерезиса.
 * Пока выхода нет, визит открыт (exitedAt = null): таймер простоя идёт.
 *
 * Разрывы трека (телефон уснул, GPS выключен) — в пользу заказчика:
 *  - если между последней точкой внутри и первой снаружи больше maxGapMs, выходом считается время статуса
 *    закрытия этапа (opts.closeAt: «В пути» для погрузки, «Выгружен» для выгрузки), если оно попало в разрыв,
 *    иначе — последняя точка внутри;
 *  - открытый визит закрывается сам, если этап уже закрыт статусом (closeAt) и точек внутри нет дольше
 *    maxGapMs (водитель нажал «Выгружен» и закрыл приложение): выход = max(closeAt, последняя точка внутри).
 *  opts.nowMs — «сейчас» для второго правила.
 */
export function computeVisits(points, zone, opts = {}) {
  const o = { ...DEFAULT_ZONE_OPTS, ...opts };
  const track = sortTrack(points).filter((p) => !(Number.isFinite(p.accuracy) && p.accuracy > o.maxAccuracyM));
  const raw = [];
  let inside = false;
  let current = null;
  for (const p of track) {
    const c = classifyPoint(p, zone, o.hysteresisM);
    if (!inside && c === 'in') {
      inside = true;
      current = { enteredAt: p.ts, exitedAt: null, lastInsideAt: p.ts };
      raw.push(current);
    } else if (inside && c === 'out') {
      inside = false;
      current.exitedAt = p.ts;
      if (p.ts - current.lastInsideAt > o.maxGapMs) {
        const ca = Number.isFinite(o.closeAt) && o.closeAt > current.lastInsideAt && o.closeAt < p.ts ? o.closeAt : null;
        current.exitedAt = ca ?? current.lastInsideAt;
        current.gap = true;
      }
      current = null;
    } else if (inside && c === 'in') {
      current.lastInsideAt = p.ts;
    }
  }
  if (current && Number.isFinite(o.closeAt) && Number.isFinite(o.nowMs) && o.closeAt >= current.enteredAt && o.nowMs - current.lastInsideAt > o.maxGapMs) {
    current.exitedAt = Math.max(o.closeAt, current.lastInsideAt);
    current.byStatus = true;
  }
  // Склейка: если между выходом и следующим входом меньше mergeGapMs — это один визит.
  const merged = [];
  for (const v of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.exitedAt !== null && v.enteredAt - prev.exitedAt < o.mergeGapMs) {
      prev.exitedAt = v.exitedAt;
      prev.lastInsideAt = v.lastInsideAt;
    } else {
      merged.push({ ...v });
    }
  }
  return merged.map(({ enteredAt, exitedAt, lastInsideAt, gap, byStatus }) => ({ enteredAt, exitedAt, lastInsideAt, ...(gap ? { gap } : {}), ...(byStatus ? { byStatus } : {}) }));
}

/** Длительность визита; открытый визит считается до nowMs. */
export function visitDurationMs(visit, nowMs) {
  const end = visit.exitedAt ?? nowMs;
  return Math.max(0, (end ?? visit.lastInsideAt) - visit.enteredAt);
}

/**
 * Сводка по зоне: суммарное время внутри (закрытые визиты + открытый до now), признак «сейчас внутри».
 */
export function zoneDwell(points, zone, nowMs, opts = {}) {
  const visits = computeVisits(points, zone, { nowMs, ...opts });
  let closedMs = 0;
  let openMs = 0;
  let open = null;
  for (const v of visits) {
    if (v.exitedAt === null) {
      open = v;
      openMs += visitDurationMs(v, nowMs);
    } else {
      closedMs += visitDurationMs(v, nowMs);
    }
  }
  return {
    zone: zone.kind,
    visits,
    inside: Boolean(open),
    firstEnteredAt: visits[0]?.enteredAt ?? null,
    lastExitedAt: open ? null : visits[visits.length - 1]?.exitedAt ?? null,
    closedMinutes: Math.floor(closedMs / 60000),
    totalMinutes: Math.floor((closedMs + openMs) / 60000),
  };
}

/**
 * Переходы вход/выход между двумя сводками (для уведомлений и журнала).
 * Сравниваются списки визитов, а не флаг inside: офлайн-пачка может содержать и вход, и выход сразу.
 */
export function diffZoneState(prev, next) {
  const events = [];
  const before = new Map((prev?.visits || []).map((v) => [v.enteredAt, v]));
  for (const v of next.visits) {
    const old = before.get(v.enteredAt);
    if (!old) events.push({ type: 'enter', zone: next.zone, at: v.enteredAt });
    if (v.exitedAt !== null && (!old || old.exitedAt === null)) events.push({ type: 'exit', zone: next.zone, at: v.exitedAt });
  }
  return events.sort((a, b) => a.at - b.at);
}
