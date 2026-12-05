// Смарт-контракт «РейсКонтроль» как чистая детерминированная функция.
// Никакого ввода-вывода, времени и случайности: всё, что нужно, приходит аргументами.
// Один в один портирован в Go chaincode: chaincode/reiskontrol/contract/logic.go
// (общие тест-векторы: chaincode/reiskontrol/testdata/formula_vectors.json).
//
// Формула: итог = фрахт + простой − штраф (всё в копейках, целые).
//   billable_minutes = записанные модулем 3 минуты сверх норматива (норматив на точку, шаг 15 мин вверх),
//                      а если их нет — max(0, demurrage_minutes − free_minutes)
//   demurrage_kop    = floor((billable_minutes × rate_kop_per_hour + 30) / 60)  // поминутно, округление
//                                                                          // до копейки «половина вверх»
//                      (совпадает с amountKopecks модуля driver: Math.round(min × ₽/ч × 100 / 60));
//                      если известны минуты по точкам (погрузка/выгрузка) — округление по каждой точке и сумма,
//                      ровно как calcDemurrage модуля driver при scope=per_zone
//   amount_kop       = freight_kop + demurrage_kop − penalty_kop          // < 0 → отказ PENALTY_EXCEEDS_AMOUNT
import { DOC_TYPES, MAX_KOP, MAX_MINUTES } from './record-schema.mjs';

export const CONTRACT_VERSION = 'rk-contract-1';
export const DEFAULT_FREE_MINUTES = 240; // норматив простоя 4 ч (ТЗ, модуль 3)
export const DEFAULT_REQUIRED_DOCS = Object.freeze([...DOC_TYPES]);

function isKop(v) {
  return Number.isSafeInteger(v) && v >= 0 && v <= MAX_KOP;
}
function isMinutes(v) {
  return Number.isSafeInteger(v) && v >= 0 && v <= MAX_MINUTES;
}

/**
 * Расчёт суммы по формуле. Бросает RangeError при некорректных входах.
 * @returns {{freight_kop:number, demurrage_kop:number, penalty_kop:number, billable_minutes:number, amount_kop:number}}
 */
export function computeSettlement({ freight_kop, demurrage_rate_kop_per_hour = 0, free_minutes = DEFAULT_FREE_MINUTES, penalty_kop = 0 }, demurrage_minutes = 0, billable_override = null, billable_by_zone = null) {
  if (!isKop(freight_kop)) throw new RangeError('freight_kop: ожидается целое ≥ 0 (копейки)');
  if (!isKop(demurrage_rate_kop_per_hour)) throw new RangeError('demurrage_rate_kop_per_hour: ожидается целое ≥ 0');
  if (!isMinutes(free_minutes)) throw new RangeError('free_minutes: ожидается целое ≥ 0');
  if (!isKop(penalty_kop)) throw new RangeError('penalty_kop: ожидается целое ≥ 0');
  if (!isMinutes(demurrage_minutes)) throw new RangeError('demurrage_minutes: ожидается целое ≥ 0');
  if (billable_override !== null && billable_override !== undefined && !isMinutes(billable_override)) {
    throw new RangeError('billable_minutes: ожидается целое ≥ 0');
  }
  if (billable_by_zone !== null && billable_by_zone !== undefined && !(Array.isArray(billable_by_zone) && billable_by_zone.every(isMinutes))) {
    throw new RangeError('billable_by_zone: ожидается массив целых ≥ 0');
  }
  // billable ≤ 1e5, rate ≤ 1e12 → произведение ≤ 1e17 > 2^53, поэтому считаем в BigInt (в Go — int64 с проверкой).
  const roundKop = (min) => (BigInt(min) * BigInt(demurrage_rate_kop_per_hour) + 30n) / 60n;
  let billable_minutes;
  let demurrage_big;
  if (billable_by_zone && billable_by_zone.length) {
    billable_minutes = billable_by_zone.reduce((a, m) => a + m, 0);
    demurrage_big = billable_by_zone.reduce((a, m) => a + roundKop(m), 0n);
  } else {
    billable_minutes = billable_override ?? Math.max(0, demurrage_minutes - free_minutes);
    demurrage_big = roundKop(billable_minutes);
  }
  if (!isMinutes(billable_minutes)) throw new RangeError('billable_minutes: переполнение');
  const demurrage_kop = Number(demurrage_big);
  if (!isKop(demurrage_kop)) throw new RangeError('demurrage_kop: переполнение');
  const amount_kop = freight_kop + demurrage_kop - penalty_kop;
  return { freight_kop, demurrage_kop, penalty_kop, billable_minutes, amount_kop };
}

/**
 * Свёртка записей реестра по одному рейсу в состояние, которое проверяет контракт.
 * records — записи rk.dlt.v1 в порядке блоков. Последняя запись каждого вида выигрывает.
 */
export function foldOrderState(records) {
  const state = {
    order_id: null,
    terms: null,
    doc_hashes: {},
    status: null,
    loaded_at: null,
    unloaded_at: null,
    demurrage_minutes: 0,
    billable_minutes: null,
    billable_by_zone: null,
    authorization: null,
    rejections: 0,
  };
  for (const r of records) {
    if (!state.order_id) state.order_id = r.order_id;
    switch (r.kind) {
      case 'terms':
        state.terms = {
          freight_kop: r.freight_kop,
          demurrage_rate_kop_per_hour: r.demurrage_rate_kop_per_hour ?? state.terms?.demurrage_rate_kop_per_hour ?? 0,
          free_minutes: r.free_minutes ?? state.terms?.free_minutes ?? DEFAULT_FREE_MINUTES,
          penalty_kop: r.penalty_kop ?? state.terms?.penalty_kop ?? 0,
        };
        break;
      case 'document':
        state.doc_hashes[r.doc_type] = r.doc_hash;
        break;
      case 'status':
        state.status = r.status;
        break;
      case 'loading':
        state.loaded_at = r.loaded_at;
        break;
      case 'unloading':
        state.unloaded_at = r.unloaded_at;
        break;
      case 'demurrage':
        state.demurrage_minutes = r.demurrage_minutes; // накопительный итог, не дельта
        state.billable_minutes = r.billable_minutes ?? null;
        state.billable_by_zone = r.loading_billable_minutes !== undefined || r.unloading_billable_minutes !== undefined
          ? [r.loading_billable_minutes ?? 0, r.unloading_billable_minutes ?? 0]
          : null;
        break;
      case 'authorization':
        state.authorization = {
          amount_kop: r.amount_kop,
          freight_kop: r.freight_kop,
          demurrage_kop: r.demurrage_kop,
          penalty_kop: r.penalty_kop,
          billable_minutes: r.billable_minutes,
          at: r.at,
        };
        break;
      case 'rejection':
        state.rejections += 1;
        break;
      default:
        break;
    }
  }
  return state;
}

/**
 * VerifyAndAuthorize.
 * @param {object} input
 * @param {string} input.order_id
 * @param {object} input.state            результат foldOrderState по платформенному узлу
 * @param {object|null} input.presented   хэши документов, предъявленные сейчас (ЭДО/плат. модуль); null — режим «только наличие»
 * @param {object|null} input.replica_doc_hashes  хэши по реплике узла-наблюдателя; null — не сверять
 * @param {number|null} input.claimed_amount_kop  сумма, которую собирается провести платёжный модуль; null — не сверять
 * @param {string[]} [input.required_docs]
 * @param {string} now ISO-время решения (передаётся снаружи ради детерминизма)
 */
export function verifyAndAuthorize(input, now) {
  const { order_id, state, presented = null, replica_doc_hashes = null, claimed_amount_kop = null } = input || {};
  const required_docs = input?.required_docs || DEFAULT_REQUIRED_DOCS;
  const reasons = [];
  const reject = () => ({ ok: false, decision: 'rejected', order_id, contract_version: CONTRACT_VERSION, reasons, at: now });

  if (!order_id || !state || typeof now !== 'string') {
    reasons.push({ code: 'INVALID_INPUT' });
    return reject();
  }

  // Повторный вызов после успешной авторизации — идемпотентно возвращаем прежнее решение, без нового сигнала.
  if (state.authorization) {
    return {
      ok: true,
      decision: 'authorized',
      duplicate: true,
      order_id,
      contract_version: CONTRACT_VERSION,
      amount_kop: state.authorization.amount_kop,
      breakdown: {
        freight_kop: state.authorization.freight_kop,
        demurrage_kop: state.authorization.demurrage_kop,
        penalty_kop: state.authorization.penalty_kop,
        billable_minutes: state.authorization.billable_minutes,
      },
      at: state.authorization.at,
      signal: null,
    };
  }

  // 1. Статус.
  if (state.status === 'dispute') reasons.push({ code: 'DISPUTED' });
  else if (state.status === 'paid') reasons.push({ code: 'ALREADY_PAID' });
  else if (state.status === 'cancelled') reasons.push({ code: 'CANCELLED' });
  else if (state.status !== 'unloaded') reasons.push({ code: 'STATUS_NOT_UNLOADED', actual: state.status ?? null });

  // 2. Хэши документов: наличие в реестре, совпадение с предъявленными и с репликой наблюдателя.
  for (const t of required_docs) {
    const anchored = state.doc_hashes?.[t];
    if (!anchored) {
      reasons.push({ code: 'MISSING_DOC_HASH', doc_type: t });
      continue;
    }
    if (presented) {
      const p = typeof presented[t] === 'string' ? presented[t].toLowerCase() : null;
      if (p !== anchored) reasons.push({ code: 'HASH_MISMATCH', doc_type: t, expected: anchored, actual: p });
    }
    if (replica_doc_hashes && replica_doc_hashes[t] !== anchored) {
      reasons.push({ code: 'REPLICA_MISMATCH', doc_type: t, expected: anchored, actual: replica_doc_hashes[t] ?? null });
    }
  }

  // 3. Хронология погрузки/выгрузки.
  if (!state.loaded_at || !state.unloaded_at) reasons.push({ code: 'TIMELINE_MISSING' });
  else if (Date.parse(state.unloaded_at) < Date.parse(state.loaded_at)) reasons.push({ code: 'TIMELINE_INVALID' });

  // 4. Формула.
  let settlement = null;
  if (!state.terms) {
    reasons.push({ code: 'MISSING_TERMS' });
  } else {
    // Минуты к оплате не могут превышать фактический простой.
    if (state.billable_minutes !== null && state.billable_minutes !== undefined && state.billable_minutes > (state.demurrage_minutes ?? 0)) {
      reasons.push({ code: 'DEMURRAGE_INCONSISTENT', billable_minutes: state.billable_minutes, demurrage_minutes: state.demurrage_minutes ?? 0 });
    } else if (state.billable_by_zone && state.billable_minutes !== null && state.billable_minutes !== undefined
      && state.billable_by_zone.reduce((a, m) => a + m, 0) !== state.billable_minutes) {
      reasons.push({ code: 'DEMURRAGE_INCONSISTENT', billable_minutes: state.billable_minutes, billable_by_zone: state.billable_by_zone });
    }
    try {
      settlement = computeSettlement(state.terms, state.demurrage_minutes ?? 0, state.billable_minutes ?? null, state.billable_by_zone ?? null);
    } catch (e) {
      reasons.push({ code: 'INVALID_INPUT', detail: e.message });
    }
    if (settlement && settlement.amount_kop < 0) {
      reasons.push({ code: 'PENALTY_EXCEEDS_AMOUNT', amount_kop: settlement.amount_kop });
    } else if (settlement && claimed_amount_kop !== null && claimed_amount_kop !== undefined && claimed_amount_kop !== settlement.amount_kop) {
      reasons.push({ code: 'AMOUNT_MISMATCH', expected: settlement.amount_kop, actual: claimed_amount_kop });
    }
  }

  if (reasons.length) return reject();

  const breakdown = {
    freight_kop: settlement.freight_kop,
    demurrage_kop: settlement.demurrage_kop,
    penalty_kop: settlement.penalty_kop,
    billable_minutes: settlement.billable_minutes,
  };
  const doc_hashes = Object.fromEntries(required_docs.map((t) => [t, state.doc_hashes[t]]));
  return {
    ok: true,
    decision: 'authorized',
    duplicate: false,
    order_id,
    contract_version: CONTRACT_VERSION,
    amount_kop: settlement.amount_kop,
    breakdown,
    at: now,
    signal: { type: 'PaymentAuthorized', order_id, amount_kop: settlement.amount_kop, breakdown, doc_hashes, authorized_at: now },
  };
}
