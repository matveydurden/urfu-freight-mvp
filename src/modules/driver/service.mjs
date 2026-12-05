// Бизнес-логика модуля driver без HTTP: статусы, телеметрия, фото, геозоны, простой, синхронизация очереди.
// Хранилище — через repo (pg-repo.mjs для PostgreSQL ядра, memory-repo.mjs для тестов и стенда).
import { checkTransition, availableActions, DRIVER_ACTIONS, STATUS, normalizeStatus } from './lib/status.mjs';
import { zoneDwell, diffZoneState } from './lib/zones.mjs';
import { calcDemurrage, accrualDelta, kopToRub } from './lib/demurrage.mjs';
import { isValidCoord } from './lib/geo.mjs';
import { isUuid, uuidFrom, sha256Hex } from './lib/ids.mjs';

export class DriverError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}
const fail = (s, code, msg) => new DriverError(s, code, msg);

export const PHOTO_KINDS = Object.freeze({
  loading: { label: 'Укладка груза', docKind: 'photo_loading' },
  seal: { label: 'Пломба', docKind: 'photo_seal' },
  weigh: { label: 'Чек весовой', docKind: 'weigh_photo' },
  unloading: { label: 'Выгрузка', docKind: 'photo_unloading' },
});

const MIME_MAGIC = [
  { type: 'image/jpeg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: 'image/png', test: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { type: 'image/webp', test: (b) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' },
];

export function createDriverService({ repo, events, notifier, storage, clock, cfg, canAccessOrder, log }) {
  const nowMs = () => (clock?.nowMs ? clock.nowMs() : Date.now());
  const emit = async (type, payload) => { try { await events?.emit(type, payload); } catch (e) { log?.error?.(`emit ${type}`, e); } };

  // ---------- общие проверки ----------
  function assertCarrier(user) {
    if (!user) throw fail(401, 'auth', 'Требуется вход');
    if (user.role !== 'carrier' && user.role !== 'admin') throw fail(403, 'forbidden', 'Действие доступно перевозчику/водителю');
  }
  async function loadOrder(user, orderId, { forWrite = false } = {}) {
    const order = await repo.getOrder(orderId);
    if (!order || !canAccessOrder(user, order)) throw fail(404, 'not_found', 'Рейс не найден');
    if (forWrite && user.role === 'carrier' && order.driver_user_id && order.driver_user_id !== user.id && order.carrier_org_id !== user.org_id) {
      throw fail(403, 'forbidden', 'Рейс назначен другому водителю');
    }
    return order;
  }
  /** Время с устройства: не из будущего (с допуском на расхождение часов), не древнее maxBackdate. */
  function normCapturedAt(v) {
    const now = nowMs();
    let t = typeof v === 'number' ? v : Date.parse(v);
    if (!Number.isFinite(t)) return { ts: now, clamped: true };
    if (t > now + cfg.maxClockSkewMs) return { ts: now, clamped: true };
    if (t < now - cfg.maxBackdateMs) throw fail(422, 'too_old', 'Событие старше допустимого срока доотправки');
    return { ts: t, clamped: false };
  }
  function requireEventId(id) {
    if (!isUuid(id)) throw fail(400, 'bad_event_id', 'client_event_id должен быть UUID');
    return id.toLowerCase();
  }
  const zonesOf = (order) => {
    const r = Number(order.geofence_radius_m) || cfg.defaultRadiusM;
    const z = [];
    const ts = (v) => (v ? new Date(v).getTime() : undefined);
    // этап закрывается статусом: погрузка — «В пути» (loaded_at), выгрузка — «Выгружен» (unloaded_at)
    if (isValidCoord(Number(order.from_lat), Number(order.from_lon))) z.push({ kind: 'loading', lat: Number(order.from_lat), lon: Number(order.from_lon), radiusM: r, closeAt: ts(order.loaded_at) });
    if (isValidCoord(Number(order.to_lat), Number(order.to_lon))) z.push({ kind: 'unloading', lat: Number(order.to_lat), lon: Number(order.to_lon), radiusM: r, closeAt: ts(order.unloaded_at) });
    return z;
  };
  const zoneOpts = (z) => ({ hysteresisM: cfg.hysteresisM, maxAccuracyM: cfg.maxAccuracyM, mergeGapMs: cfg.mergeGapMinutes * 60000, maxGapMs: cfg.maxGapMinutes * 60000, closeAt: z?.closeAt });
  // деньги закрытого рейса не трогаем: телеметрия сохраняется, но сумма и события — нет
  const FROZEN = new Set(['paid', 'cancelled']);
  const demurrageCfg = (order) => ({
    normMinutes: Number(order.downtime_norm_minutes ?? cfg.normMinutes),
    ratePerHourRub: Number(order.downtime_rate_kop_per_hour ?? cfg.defaultRateKopPerHour) / 100,
    roundStepMinutes: cfg.roundStepMinutes,
    roundMode: cfg.roundMode,
    scope: cfg.scope,
  });

  // ---------- статусы ----------
  async function applyStatus(user, orderId, { action, client_event_id: rawId, captured_at, lat, lon, accuracy } = {}) {
    assertCarrier(user);
    const id = requireEventId(rawId);
    const dup = await repo.getTelemetry(id);
    if (dup) return { result: 'duplicate', code: 'duplicate', status: dup.payload?.to || null, original: summarizeTelemetry(dup) };
    const order = await loadOrder(user, orderId, { forWrite: true });
    const state = await repo.getState(order.id);
    const check = checkTransition({ status: order.status, acceptedAt: state.accepted_at }, action);
    if (!check.ok) {
      if (check.code === 'already_done') return { result: 'duplicate', code: 'already_done', message: check.message, status: order.status };
      throw fail(check.code === 'unknown_action' ? 400 : 409, check.code, check.message);
    }
    const { ts, clamped } = normCapturedAt(captured_at);
    const from = order.status;
    const res = await repo.tx(async (t) => {
      const ins = await t.insertTelemetry({
        client_event_id: id, order_id: order.id, user_id: user.id, type: 'status', captured_at: ts,
        lat: isValidCoord(lat, lon) ? lat : null, lon: isValidCoord(lat, lon) ? lon : null, accuracy_m: Number.isFinite(accuracy) ? accuracy : null,
        payload: { action, from, to: check.to, clockClamped: clamped || undefined },
      });
      if (!ins.inserted) return { duplicate: true };
      if (check.setAccepted) await t.saveState(order.id, { ...state, accepted_at: new Date(ts).toISOString(), accepted_by: user.id });
      let updated = order;
      if (check.to !== from) {
        updated = await t.transition(order.id, check.to, { id: user.id, role: 'carrier' }, { at: new Date(ts), reason: `Водитель: ${DRIVER_ACTIONS[action].label}${clamped ? ' (время устройства скорректировано)' : ''}`, expectedStatus: from });
      }
      return { updated };
    });
    if (res.duplicate) return { result: 'duplicate', code: 'duplicate' };
    // статус закрывает этап (погрузка/выгрузка) — геозона может закрыться по нему, пересчитываем простой
    if (check.to === 'in_transit' || check.to === 'unloaded') await recomputeDowntime(order.id).catch((e) => log?.warn?.('recompute after status', e.message));
    if (action === 'accept') await notify(order.created_by, { orderId: order.id, kind: 'accepted', text: `Водитель принял рейс ${order.number}` });
    return { result: 'ok', status: res.updated.status, statusLabel: STATUS[res.updated.status], capturedAt: new Date(ts).toISOString(), delayedMs: Math.max(0, nowMs() - ts) };
  }

  // ---------- GPS ----------
  async function addTelemetry(user, orderId, points = []) {
    assertCarrier(user);
    if (!Array.isArray(points) || points.length === 0) throw fail(400, 'empty', 'Нет точек');
    if (points.length > cfg.maxPointsPerRequest) throw fail(413, 'too_many', `Не больше ${cfg.maxPointsPerRequest} точек за запрос`);
    const order = await loadOrder(user, orderId, { forWrite: true });
    const results = [];
    const inserted = [];
    for (const p of points) {
      try {
        const id = requireEventId(p.client_event_id || p.id);
        const lat = Number(p.lat);
        const lon = Number(p.lon);
        if (!isValidCoord(lat, lon)) throw fail(422, 'bad_coord', 'Некорректные координаты');
        const { ts, clamped } = normCapturedAt(p.captured_at ?? p.ts);
        const ins = await repo.insertTelemetry({
          client_event_id: id, order_id: order.id, user_id: user.id, type: 'gps', captured_at: ts, lat, lon,
          accuracy_m: Number.isFinite(Number(p.accuracy)) ? Number(p.accuracy) : null,
          payload: { speed: Number.isFinite(Number(p.speed)) ? Number(p.speed) : undefined, heading: Number.isFinite(Number(p.heading)) ? Number(p.heading) : undefined, clockClamped: clamped || undefined, sim: p.sim || undefined },
        });
        results.push({ id, result: ins.inserted ? 'ok' : 'duplicate' });
        if (ins.inserted) inserted.push({ id, ts, lat, lon });
      } catch (e) {
        results.push({ id: p.client_event_id || p.id, result: 'rejected', code: e.code || 'error', message: e.message });
      }
    }
    let downtime = null;
    if (inserted.length) {
      downtime = await recomputeDowntime(order.id);
      const last = inserted.reduce((a, b) => (b.ts > a.ts ? b : a));
      await emit('telemetry.added', {
        orderId: order.id,
        userId: user.id,
        type: 'gps',
        count: inserted.length,
        clientEventIds: inserted.map((x) => x.id),
        at: new Date(last.ts).toISOString(),
        lastPoint: { lat: last.lat, lon: last.lon, capturedAt: new Date(last.ts).toISOString() },
        delayed: inserted.some((x) => nowMs() - x.ts > 60000),
        // минуты простоя (закрытые визиты): для DLT и платежей
        ...(downtime ? { total_minutes: downtime.loadingMinutes + downtime.unloadingMinutes, billable_minutes: downtime.billableMinutes, loadingMinutes: downtime.loadingMinutes, unloadingMinutes: downtime.unloadingMinutes, downtimeKop: downtime.downtimeKop } : {}),
      });
    }
    return { results, accepted: inserted.length, duplicates: results.filter((r) => r.result === 'duplicate').length, downtime };
  }

  // ---------- фото ----------
  async function addPhoto(user, orderId, body = {}) {
    assertCarrier(user);
    const id = requireEventId(body.client_event_id);
    const dup = await repo.getTelemetry(id);
    if (dup) return { result: 'duplicate', code: 'duplicate', photo: summarizeTelemetry(dup) };
    const kind = PHOTO_KINDS[body.kind] ? body.kind : null;
    if (!kind) throw fail(422, 'bad_kind', `Тип фото: ${Object.keys(PHOTO_KINDS).join(', ')}`);
    const order = await loadOrder(user, orderId, { forWrite: true });
    const b64 = String(body.data_base64 || '').replace(/^data:[^,]+,/, '');
    if (!b64) throw fail(400, 'no_data', 'Нет файла');
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > cfg.maxPhotoBytes) throw fail(413, 'too_big', `Фото больше ${Math.round(cfg.maxPhotoBytes / 1048576)} МБ — сожмите`);
    const mime = MIME_MAGIC.find((m) => m.test(buf));
    if (!mime) throw fail(422, 'bad_type', 'Ожидается JPEG/PNG/WebP');
    const { ts, clamped } = normCapturedAt(body.captured_at);
    const sha256 = sha256Hex(buf);
    const ext = mime.type.split('/')[1].replace('jpeg', 'jpg');
    const key = `orders/${order.id}/driver/${kind}/${id}.${ext}`;
    const lat = Number(body.lat);
    const lon = Number(body.lon);
    const hasGeo = isValidCoord(lat, lon);
    const stored = await storage.putObject({ key, body: buf, contentType: mime.type, metadata: { orderId: order.id, kind, capturedAt: new Date(ts).toISOString(), clientEventId: id } });
    const ins = await repo.tx(async (t) => {
      const r = await t.insertTelemetry({
        client_event_id: id, order_id: order.id, user_id: user.id, type: 'photo', captured_at: ts,
        lat: hasGeo ? lat : null, lon: hasGeo ? lon : null, accuracy_m: Number.isFinite(Number(body.accuracy)) ? Number(body.accuracy) : null,
        payload: { kind, mime: mime.type, size: buf.length, width: body.width || null, height: body.height || null, originalSize: body.original_size || null, clockClamped: clamped || undefined },
        storage_key: key, sha256,
      });
      if (!r.inserted) return r;
      await t.addDocument({
        order_id: order.id, kind: PHOTO_KINDS[kind].docKind, title: `${PHOTO_KINDS[kind].label} · ${new Date(ts).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
        storage_key: key, mime: mime.type, size_bytes: buf.length, sha256, status: 'uploaded', provider: 'driver_pwa',
        meta: { clientEventId: id, capturedAt: new Date(ts).toISOString(), lat: hasGeo ? lat : null, lon: hasGeo ? lon : null }, created_by: user.id,
      });
      return r;
    });
    if (!ins.inserted) return { result: 'duplicate', code: 'duplicate' };
    await emit('telemetry.added', {
      orderId: order.id, userId: user.id, type: 'photo', count: 1, client_event_id: id, clientEventIds: [id],
      at: new Date(ts).toISOString(), sha256,
      payload: { kind: PHOTO_KINDS[kind].docKind, photoKind: kind }, // weigh_photo → DLT пишет хэш чека весовой
      photo: { kind, sha256, storageKey: key, capturedAt: new Date(ts).toISOString(), docKind: PHOTO_KINDS[kind].docKind },
      delayed: nowMs() - ts > 60000,
    });
    return { result: 'ok', photo: { id, kind, sha256, size: buf.length, capturedAt: new Date(ts).toISOString(), url: `/api/driver/photos/${id}` } };
  }

  // ---------- геозоны и простой ----------
  /**
   * Пересчёт по всему треку рейса (детерминированно, порядок прихода не важен).
   * В сумму рейса идёт только закрытый визит; при изменении — запись в orders и событие demurrage.accrued с дельтой.
   */
  async function recomputeDowntime(orderId) {
    const order = await repo.getOrder(orderId);
    if (!order) return null;
    if (FROZEN.has(order.status)) return { frozen: true, status: order.status, downtimeKop: Number(order.downtime_kop) || 0, totalKop: Number(order.total_kop ?? order.freight_kop) };
    const zones = zonesOf(order);
    if (!zones.length) return null;
    const track = await repo.listGps(order.id);
    const now = nowMs();
    const prevState = await repo.getState(order.id);
    const summaries = zones.map((z) => zoneDwell(track, z, now, zoneOpts(z)));
    const dcfg = demurrageCfg(order);
    const closed = calcDemurrage(summaries.map((s) => ({ zone: s.zone, minutes: s.closedMinutes })), dcfg);
    const live = calcDemurrage(summaries.map((s) => ({ zone: s.zone, minutes: s.totalMinutes })), dcfg);
    const prevAccrued = prevState.accrued || null;
    const delta = accrualDelta(prevAccrued, closed);

    // события входа/выхода — в telemetry_events с детерминированным id (повторный пересчёт не дублирует)
    const zoneEvents = [];
    for (const s of summaries) {
      const prev = (prevState.zones || []).find((z) => z.zone === s.zone);
      for (const ev of diffZoneState(prev, s)) {
        const z = zones.find((x) => x.kind === s.zone);
        const ins = await repo.insertTelemetry({
          client_event_id: uuidFrom(`${order.id}:${ev.zone}:${ev.type}:${ev.at}`), order_id: order.id, user_id: null,
          type: ev.type === 'enter' ? 'geofence_enter' : 'geofence_exit', captured_at: ev.at, lat: z.lat, lon: z.lon, accuracy_m: null,
          payload: { zone: ev.zone, radiusM: z.radiusM, source: 'server' },
        });
        if (ins.inserted) zoneEvents.push({ ...ev, id: ins.row.client_event_id });
      }
    }
    const loadingMinutes = summaries.find((s) => s.zone === 'loading')?.closedMinutes ?? 0;
    const unloadingMinutes = summaries.find((s) => s.zone === 'unloading')?.closedMinutes ?? 0;
    const freight = Number(order.freight_kop) || 0;
    const penalty = Number(order.penalty_kop) || 0;
    const totalKop = freight + closed.amountKop - penalty;

    const newState = {
      ...prevState,
      zones: summaries.map((s) => ({ zone: s.zone, inside: s.inside, visits: s.visits, closedMinutes: s.closedMinutes, totalMinutes: s.totalMinutes })),
      accrued: { amountKop: closed.amountKop, billableMinutes: closed.billableMinutes, lines: closed.lines },
      recomputed_at: new Date(now).toISOString(),
    };
    await repo.saveState(order.id, newState);
    if (delta.changed || Number(order.loading_downtime_minutes) !== loadingMinutes || Number(order.unloading_downtime_minutes) !== unloadingMinutes) {
      await repo.patchOrder(order.id, {
        loading_downtime_minutes: loadingMinutes,
        unloading_downtime_minutes: unloadingMinutes,
        downtime_billable_minutes: closed.billableMinutes,
        downtime_kop: closed.amountKop,
        total_kop: totalKop,
      });
    }
    if (delta.changed) {
      // одно событие на каждую изменившуюся строку (зону): абсолютные значения + accrualId — потребитель делает upsert,
      // повтор/переупорядочивание событий не удваивает сумму. Поля trip-уровня (total_minutes, billable_minutes) — для DLT.
      const prevLines = new Map((prevAccrued?.lines || []).map((l) => [l.zone, l]));
      const exitAt = (zone) => {
        const s = summaries.find((x) => x.zone === zone);
        return s?.lastExitedAt ? new Date(s.lastExitedAt).toISOString() : new Date(now).toISOString();
      };
      for (const line of closed.lines) {
        const prev = prevLines.get(line.zone);
        if (prev && prev.amountKop === line.amountKop && prev.billableMinutes === line.billableMinutes) continue;
        if (!prev && line.amountKop === 0 && line.billableMinutes === 0) continue;
        const accrualId = `demurrage:${order.id}:${line.zone}`;
        await emit('demurrage.accrued', {
          orderId: order.id,
          number: order.number,
          accrualId,
          event_id: uuidFrom(`${accrualId}:${line.billableMinutes}:${line.amountKop}`),
          zone: line.zone,
          at: line.zone === 'trip' ? new Date(now).toISOString() : exitAt(line.zone),
          minutes: line.billableMinutes, // оплачиваемые минуты по зоне (сверх норматива, после округления)
          amountKop: line.amountKop, // сумма по зоне (абсолютная)
          zoneDwellMinutes: line.dwellMinutes,
          deltaKop: line.amountKop - (prev?.amountKop || 0),
          correction: line.amountKop < (prev?.amountKop || 0),
          total_minutes: closed.dwellMinutes, // весь простой рейса (в т.ч. в нормативе)
          billable_minutes: closed.billableMinutes, // к оплате по рейсу
          loadingMinutes,
          unloadingMinutes,
          downtimeKop: closed.amountKop,
          free_minutes: dcfg.normMinutes,
          normMinutes: dcfg.normMinutes,
          demurrage_rate_kop_per_hour: Math.round(dcfg.ratePerHourRub * 100),
          roundStepMinutes: dcfg.roundStepMinutes,
          scope: dcfg.scope,
          freightKop: freight,
          penaltyKop: penalty,
          totalKop,
        });
      }
      if (delta.deltaKop > 0) {
        const text = `Простой по рейсу ${order.number}: ${closed.billableMinutes} мин сверх норматива, +${kopToRub(delta.deltaKop).toLocaleString('ru-RU')} ₽ (итого ${kopToRub(totalKop).toLocaleString('ru-RU')} ₽)`;
        await notify(order.driver_user_id, { orderId: order.id, kind: 'demurrage', text });
        await notify(order.created_by, { orderId: order.id, kind: 'demurrage', text });
      }
    }
    for (const ev of zoneEvents) {
      await emit('telemetry.added', {
        orderId: order.id, type: ev.type === 'enter' ? 'geofence_enter' : 'geofence_exit', client_event_id: ev.id, count: 1,
        at: new Date(ev.at).toISOString(), payload: { zone: ev.zone, source: 'server' },
        total_minutes: closed.dwellMinutes, billable_minutes: closed.billableMinutes,
      });
    }
    for (const ev of zoneEvents) {
      const label = ev.zone === 'loading' ? 'погрузки' : 'выгрузки';
      if (ev.type === 'enter' && now - ev.at < 30 * 60000) {
        await notify(order.driver_user_id, { orderId: order.id, kind: 'geofence', text: `Рейс ${order.number}: вы в зоне ${label}, таймер простоя запущен. Норматив ${Math.round(dcfg.normMinutes / 60 * 10) / 10} ч.` });
      }
    }
    return {
      zones: newState.zones,
      loadingMinutes,
      unloadingMinutes,
      billableMinutes: closed.billableMinutes,
      downtimeKop: closed.amountKop,
      totalKop,
      live: { billableMinutes: live.billableMinutes, downtimeKop: live.amountKop, lines: live.lines },
      normMinutes: dcfg.normMinutes,
      ratePerHourKop: Math.round(dcfg.ratePerHourRub * 100),
      zoneEvents,
      lines: closed.lines,
    };
  }

  /** Сводка простоя для карточки (без побочных эффектов: открытые визиты считаются до «сейчас»). */
  async function downtimeView(order) {
    const zones = zonesOf(order);
    const track = await repo.listGps(order.id);
    const now = nowMs();
    const dcfg = demurrageCfg(order);
    const summaries = zones.map((z) => ({ ...zoneDwell(track, z, now, zoneOpts(z)), radiusM: z.radiusM, lat: z.lat, lon: z.lon }));
    const live = calcDemurrage(summaries.map((s) => ({ zone: s.zone, minutes: s.totalMinutes })), dcfg);
    return {
      normMinutes: dcfg.normMinutes,
      ratePerHourKop: Math.round(dcfg.ratePerHourRub * 100),
      roundStepMinutes: dcfg.roundStepMinutes,
      scope: dcfg.scope,
      zones: summaries.map((s) => ({
        zone: s.zone, inside: s.inside, radiusM: s.radiusM, lat: s.lat, lon: s.lon,
        enteredAt: s.firstEnteredAt ? new Date(s.firstEnteredAt).toISOString() : null,
        exitedAt: s.lastExitedAt ? new Date(s.lastExitedAt).toISOString() : null,
        minutes: s.totalMinutes, closedMinutes: s.closedMinutes,
        line: live.lines.find((l) => l.zone === s.zone) || null,
      })),
      accrued: { billableMinutes: Number(order.downtime_billable_minutes) || 0, downtimeKop: Number(order.downtime_kop) || 0, totalKop: Number(order.total_kop ?? order.freight_kop) },
      forecast: { billableMinutes: live.billableMinutes, downtimeKop: live.amountKop, totalKop: (Number(order.freight_kop) || 0) + live.amountKop - (Number(order.penalty_kop) || 0) },
      points: track.length,
    };
  }

  // ---------- чтение ----------
  async function orderCard(user, orderId) {
    const order = await loadOrder(user, orderId);
    return cardOf(order, user, { full: true });
  }
  async function cardOf(order, user, { full = false } = {}) {
    const state = await repo.getState(order.id);
    const status = normalizeStatus(order.status);
    const card = {
      id: order.id,
      number: order.number,
      status,
      statusLabel: STATUS[status] || order.status,
      acceptedAt: state.accepted_at || null,
      actions: user.role === 'carrier' || user.role === 'admin' ? availableActions({ status, acceptedAt: state.accepted_at }).map((a) => ({ action: a, label: DRIVER_ACTIONS[a].label })) : [],
      from: { city: order.from_city, address: order.from_address, lat: order.from_lat, lon: order.from_lon },
      to: { city: order.to_city, address: order.to_address, lat: order.to_lat, lon: order.to_lon },
      geofenceRadiusM: Number(order.geofence_radius_m) || cfg.defaultRadiusM,
      loadingAt: order.loading_at,
      cargo: { metal: order.metal_type, weightT: order.cargo_weight_t, bodyType: order.body_type, lengthM: order.length_m, koniki: order.need_koniki },
      distanceKm: order.distance_km,
      freightKop: Number(order.freight_kop),
      downtimeKop: Number(order.downtime_kop) || 0,
      totalKop: Number(order.total_kop ?? order.freight_kop),
      statusChangedAt: order.status_changed_at,
    };
    if (full) {
      card.downtime = await downtimeView(order);
      card.photos = (await repo.listPhotos(order.id)).map((p) => ({ id: p.client_event_id, kind: p.payload?.kind, capturedAt: p.captured_at, receivedAt: p.received_at, sha256: p.sha256, size: p.payload?.size, url: `/api/driver/photos/${p.client_event_id}` }));
      card.timeline = (await repo.listTelemetry(order.id, ['status', 'geofence_enter', 'geofence_exit', 'photo'])).map((e) => ({ type: e.type, at: e.captured_at, receivedAt: e.received_at, payload: e.payload }));
    }
    return card;
  }
  async function listOrders(user) {
    assertCarrier(user);
    const rows = await repo.listOrdersForUser(user);
    const active = rows.filter((o) => !['cancelled'].includes(o.status));
    return Promise.all(active.map((o) => cardOf(o, user)));
  }
  async function getPhoto(user, eventId) {
    if (!isUuid(eventId)) throw fail(404, 'not_found', 'Фото не найдено');
    const ev = await repo.getTelemetry(eventId.toLowerCase());
    if (!ev || ev.type !== 'photo') throw fail(404, 'not_found', 'Фото не найдено');
    await loadOrder(user, ev.order_id);
    const obj = await storage.getObject(ev.storage_key);
    return { body: obj.body, type: ev.payload?.mime || obj.contentType || 'image/jpeg', sha256: ev.sha256 };
  }
  async function track(user, orderId) {
    const order = await loadOrder(user, orderId);
    const pts = await repo.listGps(order.id);
    return { orderId: order.id, number: order.number, points: pts.map((p) => ({ lat: p.lat, lon: p.lon, accuracy: p.accuracy, capturedAt: new Date(p.ts).toISOString(), delayed: p.delayed })) };
  }

  // ---------- пакетная синхронизация офлайн-очереди ----------
  /**
   * items: [{ id (client_event_id), kind: 'status'|'photo'|'gps', orderId, capturedAt, payload }]
   * Ответ по каждому: { id, status (HTTP-код), result: ok|duplicate|rejected|retry, code, message, data }
   */
  async function sync(user, items = []) {
    assertCarrier(user);
    if (!Array.isArray(items)) throw fail(400, 'bad_items', 'items должен быть массивом');
    const out = [];
    const blocked = new Set(); // рейсы, у которых статус из этой пачки получил retry: следующие статусы ждут
    for (const it of items) {
      if (it.kind === 'status' && blocked.has(String(it.orderId))) {
        out.push({ id: it.id, status: 503, result: 'retry', code: 'blocked_by_previous', message: 'Предыдущий статус рейса ещё не принят — повторим по порядку' });
        continue;
      }
      try {
        let data;
        if (it.kind === 'status') {
          data = await applyStatus(user, it.orderId, { ...it.payload, client_event_id: it.id, captured_at: it.capturedAt });
        } else if (it.kind === 'photo') {
          data = await addPhoto(user, it.orderId, { ...it.payload, client_event_id: it.id, captured_at: it.capturedAt });
        } else if (it.kind === 'gps') {
          const pts = (it.payload?.points || []).map((p) => ({ ...p, client_event_id: p.client_event_id || p.id }));
          data = await addTelemetry(user, it.orderId, pts);
          data.result = data.accepted > 0 ? 'ok' : data.duplicates === pts.length ? 'duplicate' : data.results.every((r) => r.result === 'rejected') ? 'rejected' : 'ok';
        } else {
          throw fail(400, 'bad_kind', `Неизвестный тип события: ${it.kind}`);
        }
        out.push({ id: it.id, status: 200, result: data.result || 'ok', code: data.code, message: data.message, data });
      } catch (e) {
        const status = e.statusCode || 500;
        const result = status >= 500 || status === 429 ? 'retry' : status === 401 ? 'auth' : 'rejected';
        if (it.kind === 'status' && result !== 'rejected') blocked.add(String(it.orderId));
        out.push({ id: it.id, status, result, code: e.code || 'error', message: e.message });
        if (status >= 500) log?.error?.('driver sync item failed', e);
      }
    }
    return { results: out, serverTime: new Date(nowMs()).toISOString() };
  }

  // ---------- уведомления ----------
  async function notify(userId, msg) {
    if (!userId || !notifier) return null;
    try { return await notifier.send({ userId, ...msg }); } catch (e) { log?.warn?.('notify failed', e); return null; }
  }

  function summarizeTelemetry(e) {
    return { id: e.client_event_id, type: e.type, capturedAt: e.captured_at, receivedAt: e.received_at, payload: e.payload, sha256: e.sha256 || null };
  }

  /** Пересчёт рейсов с открытыми визитами (таймер идёт): автозакрытие по статусу + разрыву, сдвиг часов демо. */
  async function recomputeOpen() {
    const ids = await repo.listOpenZoneOrders().catch(() => []);
    for (const id of ids) await recomputeDowntime(id).catch((e) => log?.warn?.('recompute open', e.message));
    return ids.length;
  }

  return { recomputeOpen, applyStatus, addTelemetry, addPhoto, recomputeDowntime, downtimeView, orderCard, listOrders, getPhoto, track, sync, notify, zonesOf };
}
