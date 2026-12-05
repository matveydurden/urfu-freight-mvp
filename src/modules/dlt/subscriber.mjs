// Подписчик на события ядра → автозапись в реестр.
// mapEventToRecords — чистая функция: из произвольного payload (в котором МОГУТ быть ПДн: ФИО водителя,
// телефон, госномер, адрес) извлекаются только разрешённые поля. Всё остальное отбрасывается, не копируется.
import { isSha256Hex } from './canonical.mjs';
import { ORDER_STATUSES, STATUS_LABELS_RU, normalizeIso } from './record-schema.mjs';
import { DEFAULT_FREE_MINUTES } from './contract.mjs';

export const SUBSCRIBED_EVENTS = Object.freeze([
  'order.created',
  'order.reserved',
  'order.status_changed',
  'document.signed',
  'demurrage.accrued',
  'telemetry.added',
  'dispute.opened',
  'payment.settled',
]);

const RU_TO_CODE = Object.fromEntries(Object.entries(STATUS_LABELS_RU).map(([code, ru]) => [ru.toLowerCase(), code]));
const STATUS_ALIASES = {
  new: 'created', draft: 'created', funds_reserved: 'reserved', money_reserved: 'reserved', driver_assigned: 'assigned',
  carrier_assigned: 'assigned', at_loading: 'loading', loading_started: 'loading', on_the_way: 'in_transit',
  transit: 'in_transit', delivered: 'unloaded', unloading_done: 'unloaded', settled: 'paid', disputed: 'dispute', canceled: 'cancelled',
};

export function normalizeStatus(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (ORDER_STATUSES.includes(v)) return v;
  const lower = v.toLowerCase();
  return RU_TO_CODE[lower] || STATUS_ALIASES[lower.replace(/[\s-]+/g, '_')] || null;
}

export function normalizeDocType(value) {
  const v = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['etrn', 'этрн', 'ettn', 'etn', 'waybill', 'e_waybill', 'transport_waybill'].includes(v)) return 'etrn';
  if (['upd', 'упд', 'universal_transfer_document'].includes(v)) return 'upd';
  if (['weight_photo', 'weigh_photo', 'weigh', 'weight', 'scale', 'scale_ticket', 'weight_ticket', 'photo_weight', 'weighbridge', 'фото_весов', 'чек_весовой'].includes(v)) return 'weight_photo';
  return null;
}

function pickOrderId(p) {
  const v = p?.order_id ?? p?.orderId ?? p?.order?.id ?? p?.trip_id ?? p?.tripId;
  return v === undefined || v === null ? null : String(v);
}

function pickTime(p, ...fields) {
  for (const f of fields) {
    const v = p?.[f];
    if (v === undefined || v === null) continue;
    const iso = normalizeIso(typeof v === 'number' ? new Date(v).toISOString() : v instanceof Date ? v.toISOString() : String(v));
    if (iso) return iso;
    // допускаем ISO с таймзоной/без миллисекунд от других модулей
    const t = Date.parse(String(v));
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  return null;
}

function pickKop(p, kopFields, rubFields) {
  for (const f of kopFields) if (Number.isSafeInteger(p?.[f]) && p[f] >= 0) return p[f];
  for (const f of rubFields) {
    const v = typeof p?.[f] === 'string' ? Number(p[f].replace(',', '.')) : p?.[f];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.round(v * 100);
  }
  return null;
}

function pickInt(p, fields) {
  for (const f of fields) {
    const v = p?.[f];
    if (Number.isFinite(v) && v >= 0) return Math.round(v);
  }
  return null;
}

function pickHash(p) {
  for (const f of ['sha256', 'doc_hash', 'hash', 'file_sha256', 'content_sha256']) {
    const v = typeof p?.[f] === 'string' ? p[f].toLowerCase() : null;
    if (isSha256Hex(v)) return v;
  }
  return null;
}

function eventKey(type, p, suffix) {
  const id = p?.event_id ?? p?.eventId ?? p?.client_event_id ?? p?.document_id ?? p?.documentId ?? p?.id;
  return id !== undefined && id !== null ? `${type}:${id}:${suffix}` : null;
}

// Условия расчёта: из payload и/или строки заказа ядра (payload.order — строка orders: freight_kop,
// downtime_rate_kop_per_hour, downtime_norm_minutes, penalty_kop). Остальные колонки заказа (адреса, водитель…) не читаются.
function termsRecord(p, orderId, at, type, prevTerms) {
  const o = p?.order && typeof p.order === 'object' ? p.order : {};
  const freight = pickKop(p, ['freight_kop', 'freightKop', 'amount_kop'], ['freight_rub', 'freightRub', 'amount_rub']) ?? pickKop(o, ['freight_kop'], []);
  const rate = pickKop(p, ['demurrage_rate_kop_per_hour', 'downtime_rate_kop_per_hour'], ['demurrage_rate_rub_per_hour', 'demurrageRateRubPerHour', 'ratePerHourRub'])
    ?? pickKop(o, ['downtime_rate_kop_per_hour'], []);
  const free = pickInt(p, ['free_minutes', 'downtime_norm_minutes', 'demurrage_norm_minutes', 'norm_minutes', 'normMinutes']) ?? pickInt(o, ['downtime_norm_minutes']);
  const penalty = pickKop(p, ['penalty_kop', 'penaltyKop'], ['penalty_rub', 'penaltyRub']) ?? pickKop(o, ['penalty_kop'], []);
  const freight_kop = freight ?? prevTerms?.freight_kop ?? null;
  if (freight_kop === null) return null;
  if (freight === null && rate === null && free === null && penalty === null) return null;
  const rec = {
    kind: 'terms', order_id: orderId, at, source_event: type, freight_kop,
    demurrage_rate_kop_per_hour: rate ?? prevTerms?.demurrage_rate_kop_per_hour,
    free_minutes: free ?? prevTerms?.free_minutes,
    penalty_kop: penalty ?? prevTerms?.penalty_kop,
  };
  // Не плодим одинаковые условия.
  if (prevTerms && ['freight_kop', 'demurrage_rate_kop_per_hour', 'free_minutes', 'penalty_kop'].every((k) => (rec[k] ?? null) === (prevTerms[k] ?? null))) return null;
  return rec;
}

// Простой: из payload события простоя/телеметрии или из строки заказа ядра.
function demurrageRecord(p, orderId, at, type, state) {
  const o = p?.order && typeof p.order === 'object' ? p.order : {};
  let total = pickInt(p, ['total_minutes', 'demurrage_minutes', 'dwell_minutes', 'dwellMinutes', 'idle_minutes', 'minutes']);
  let billable = pickInt(p, ['billable_minutes', 'billableMinutes', 'downtime_billable_minutes']);
  if (total === null && (Number.isFinite(o.loading_downtime_minutes) || Number.isFinite(o.unloading_downtime_minutes))) {
    total = (o.loading_downtime_minutes || 0) + (o.unloading_downtime_minutes || 0);
    if (billable === null) billable = pickInt(o, ['downtime_billable_minutes']);
  }
  if (total === null && billable !== null) total = billable + (state?.terms?.free_minutes ?? DEFAULT_FREE_MINUTES);
  if (total === null) return null;
  if (billable !== null && billable > total) total = billable; // защитно: минуты к оплате ⊂ фактического простоя

  // Минуты к оплате по точкам (модуль 3 округляет сумму по каждой точке отдельно). Событие driver приходит
  // на каждую изменившуюся точку: { zone, minutes: оплачиваемые по точке, billable_minutes: по рейсу }.
  let zones = state?.billable_by_zone ? [...state.billable_by_zone] : null;
  const zone = String(p?.zone ?? '').toLowerCase();
  const zoneIdx = zone === 'loading' ? 0 : zone === 'unloading' ? 1 : -1;
  if (zoneIdx >= 0 && Number.isFinite(p.minutes) && p.minutes >= 0) {
    zones = zones || [0, 0];
    zones[zoneIdx] = Math.round(p.minutes);
    // вторая точка однозначно = итог по рейсу − эта точка
    if (billable !== null && billable >= zones[zoneIdx]) zones[1 - zoneIdx] = billable - zones[zoneIdx];
  }
  if (zones && billable !== null && zones[0] + zones[1] !== billable) zones = null; // не сходится с итогом — округляем по итогу
  const sameZones = JSON.stringify(zones) === JSON.stringify(state?.billable_by_zone ?? null);
  if (state && state.demurrage_minutes === total && (state.billable_minutes ?? null) === billable && sameZones) return null;
  if (!state?.demurrage_minutes && total === 0 && !billable) return null;
  return {
    kind: 'demurrage', order_id: orderId, at, source_event: type, demurrage_minutes: total, billable_minutes: billable ?? undefined,
    loading_billable_minutes: zones ? zones[0] : undefined,
    unloading_billable_minutes: zones ? zones[1] : undefined,
  };
}

/**
 * @param {string} type    имя события
 * @param {object} payload произвольный payload ядра/модулей
 * @param {object} [ctx]
 * @param {object} [ctx.state]  текущее состояние рейса в реестре (foldOrderState) — для дополнения terms/минут
 * @param {string} [ctx.now]    время по умолчанию
 * @returns {Array<{record:object, idempotencyKey:string|null}>}
 */
export function mapEventToRecords(type, payload, { state = null, now = new Date().toISOString() } = {}) {
  const p = payload || {};
  const o = p.order && typeof p.order === 'object' ? p.order : {};
  const orderId = pickOrderId(p);
  if (!orderId) return [];
  const at = pickTime(p, 'at', 'occurred_at', 'timestamp', 'changed_at', 'signed_at', 'captured_at', 'capturedAt')
    || (type === 'order.status_changed' ? pickTime(o, 'status_changed_at') : null)
    || (type === 'order.created' ? pickTime(o, 'created_at') : null)
    || now;
  const out = [];
  const push = (record, suffix, keySource = p) => {
    if (record) out.push({ record, idempotencyKey: eventKey(type, keySource, suffix) });
  };
  // Тот же хэш документа уже заякорен / тот же статус уже последний — повтор события ничего не пишет.
  const sameDoc = (docType, hash) => state?.doc_hashes?.[docType] === hash;

  switch (type) {
    case 'order.created':
    case 'order.reserved': {
      push(termsRecord(p, orderId, at, type, state?.terms), 'terms');
      break;
    }
    case 'order.status_changed': {
      const status = normalizeStatus(p.to ?? p.status ?? p.new_status ?? p.newStatus);
      if (!status) break;
      push(termsRecord(p, orderId, at, type, state?.terms), 'terms'); // штраф/ставка могли поменяться
      push(demurrageRecord(p, orderId, at, type, state), 'demurrage');
      if (status === 'in_transit' || (status === 'unloaded' && !state?.loaded_at)) {
        const loadedAt = pickTime(p, 'loaded_at') || pickTime(o, 'loaded_at') || (status === 'in_transit' ? at : null);
        if (loadedAt && loadedAt !== state?.loaded_at) push({ kind: 'loading', order_id: orderId, at, source_event: type, loaded_at: loadedAt }, 'loading');
      }
      if (status === 'unloaded') {
        const unloadedAt = pickTime(p, 'unloaded_at') || pickTime(o, 'unloaded_at') || at;
        if (unloadedAt !== state?.unloaded_at) push({ kind: 'unloading', order_id: orderId, at, source_event: type, unloaded_at: unloadedAt }, 'unloading');
      }
      // статус — последним: авто-авторизация смотрит на уже записанные минуты/время
      if (state?.status !== status) push({ kind: 'status', order_id: orderId, at, source_event: type, status }, 'status');
      break;
    }
    case 'document.signed': {
      const d = p.document && typeof p.document === 'object' ? { ...p.document, ...p, document: undefined } : p;
      const docType = normalizeDocType(d.doc_type ?? d.docType ?? d.kind ?? d.type);
      const hash = pickHash(d) || pickHash(p.document);
      const docAt = pickTime(p, 'at', 'signed_at') || pickTime(p.document, 'signed_at', 'updated_at') || at;
      // ЭДО шлёт событие на каждый титул (Т1…Т4); якорим документ, когда он подписан полностью.
      const partial = p.fully_signed === false || p.fullySigned === false;
      if (docType && hash && !partial && !sameDoc(docType, hash)) {
        push({ kind: 'document', order_id: orderId, at: docAt, source_event: type, doc_type: docType, doc_hash: hash }, `doc:${docType}:${hash.slice(0, 16)}`, p.document || p);
      }
      break;
    }
    case 'demurrage.accrued': {
      push(demurrageRecord(p, orderId, at, type, state), 'demurrage');
      // Из события простоя берём только тариф/норматив (сумма простоя в payload — это не фрахт).
      const tariff = {};
      for (const f of ['demurrage_rate_kop_per_hour', 'demurrage_rate_rub_per_hour', 'demurrageRateRubPerHour', 'ratePerHourRub', 'free_minutes', 'normMinutes', 'norm_minutes']) {
        if (p[f] !== undefined) tariff[f] = p[f];
      }
      if (state?.terms) push(termsRecord(tariff, orderId, at, type, state.terms), 'terms');
      break;
    }
    case 'telemetry.added': {
      const kind = String(p.type ?? p.kind ?? p.event ?? '').toLowerCase();
      const pl = p.payload && typeof p.payload === 'object' ? p.payload : {};
      const hash = pickHash(p);
      const photoKind = normalizeDocType(pl.photo_kind ?? pl.photoKind ?? pl.kind ?? p.photo_kind ?? p.photoKind ?? p.category);
      if (hash && photoKind === 'weight_photo' && !sameDoc('weight_photo', hash)) {
        push({ kind: 'document', order_id: orderId, at, source_event: type, doc_type: 'weight_photo', doc_hash: hash }, 'doc:weight_photo');
      }
      const zone = String(pl.zone ?? p.zone ?? '').toLowerCase();
      if (['loaded', 'loading_done', 'loading_finished'].includes(kind) || (kind === 'geofence_exit' && ['loading', 'pickup', 'from'].includes(zone))) {
        if (!state?.loaded_at) push({ kind: 'loading', order_id: orderId, at, source_event: type, loaded_at: at }, 'loading');
      }
      if (['unloaded', 'unloading_done', 'unloading_finished'].includes(kind)) {
        push({ kind: 'unloading', order_id: orderId, at, source_event: type, unloaded_at: at }, 'unloading');
      }
      push(demurrageRecord({ ...pl, ...p, minutes: undefined }, orderId, at, type, state), 'demurrage');
      break;
    }
    case 'dispute.opened':
      if (state?.status !== 'dispute') push({ kind: 'status', order_id: orderId, at, source_event: type, status: 'dispute' }, 'status');
      break;
    case 'payment.settled':
      if (state?.status !== 'paid') push({ kind: 'status', order_id: orderId, at, source_event: type, status: 'paid' }, 'status');
      break;
    default:
      break;
  }
  // undefined/null-поля вычищаются (так стабильнее idempotency по содержимому).
  for (const x of out) for (const k of Object.keys(x.record)) if (x.record[k] === undefined || x.record[k] === null) delete x.record[k];
  return out;
}
