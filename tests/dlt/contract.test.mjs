// Смарт-контракт как чистая функция: формула (граничные случаи, округление), хэши, статус, сигнал PaymentAuthorized.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { computeSettlement, foldOrderState, verifyAndAuthorize, CONTRACT_VERSION } from '../../src/modules/dlt/contract.mjs';
import { calcDemurrage } from '../../src/modules/driver/lib/demurrage.mjs';

const vectors = JSON.parse(fs.readFileSync(new URL('../../chaincode/reiskontrol/testdata/formula_vectors.json', import.meta.url), 'utf8')).vectors;
const NOW = '2026-12-06T12:00:00.000Z';
const H = { etrn: '1'.repeat(64), upd: '2'.repeat(64), weight_photo: '3'.repeat(64) };
const ORDER = 'ORD-1';

function readyState(over = {}) {
  return {
    order_id: ORDER,
    terms: { freight_kop: 8_000_000, demurrage_rate_kop_per_hour: 120_000, free_minutes: 240, penalty_kop: 250_000 },
    doc_hashes: { ...H },
    status: 'unloaded',
    loaded_at: '2026-12-05T08:00:00.000Z',
    unloaded_at: '2026-12-05T20:00:00.000Z',
    demurrage_minutes: 330,
    billable_minutes: null,
    authorization: null,
    ...over,
  };
}

test('формула: общие тест-векторы (те же, что в Go chaincode)', () => {
  assert.ok(vectors.length >= 10);
  for (const v of vectors) {
    if (v.expect_error) {
      assert.throws(() => computeSettlement(v.terms, v.demurrage_minutes, v.billable_minutes, v.billable_by_zone), RangeError, v.name);
      continue;
    }
    const r = computeSettlement(v.terms, v.demurrage_minutes, v.billable_minutes, v.billable_by_zone);
    assert.equal(r.billable_minutes, v.expect.billable_minutes, `${v.name}: billable`);
    assert.equal(r.demurrage_kop, v.expect.demurrage_kop, `${v.name}: demurrage_kop`);
    assert.equal(r.amount_kop, v.expect.amount_kop, `${v.name}: amount_kop`);
    assert.ok(Number.isSafeInteger(r.amount_kop));
  }
});

test('округление совпадает с модулем driver (Math.round(min × ₽/ч × 100 / 60))', () => {
  for (let min = 0; min <= 600; min += 7) {
    for (const rub of [1, 333, 999, 1000, 1250, 1777]) {
      const driver = Math.round((min * rub * 100) / 60);
      const ours = computeSettlement({ freight_kop: 1, demurrage_rate_kop_per_hour: rub * 100, free_minutes: 0 }, min).demurrage_kop;
      assert.equal(ours, driver, `${min} мин × ${rub} ₽/ч`);
    }
  }
});

test('по точкам — как calcDemurrage модуля driver (норматив на точку, шаг 15 мин, сумма округлений)', () => {
  for (const rateKop of [100000, 100001, 100003, 123457, 99999]) {
    for (const [load, unload] of [[250, 300], [241, 241], [600, 0], [255, 255], [480, 300]]) {
      const drv = calcDemurrage([{ zone: 'loading', minutes: load }, { zone: 'unloading', minutes: unload }], { ratePerHourRub: rateKop / 100 });
      // точный половинный случай (x,5 коп.) модуль driver считает во float и может округлить вниз — его не сравниваем
      const half = drv.lines.some((l) => (l.billableMinutes * rateKop) % 60 === 30);
      if (half) continue;
      const ours = computeSettlement({ freight_kop: 1, demurrage_rate_kop_per_hour: rateKop, free_minutes: 240 }, load + unload, drv.billableMinutes, drv.lines.map((l) => l.billableMinutes));
      assert.equal(ours.demurrage_kop, drv.amountKop, `${load}/${unload} мин × ${rateKop} коп/ч`);
    }
  }
});

test('успех: сумма = фрахт + простой − штраф, сигнал PaymentAuthorized', () => {
  const r = verifyAndAuthorize({ order_id: ORDER, state: readyState(), presented: { ...H }, claimed_amount_kop: 7_930_000 }, NOW);
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(r.decision, 'authorized');
  assert.equal(r.amount_kop, 7_930_000);
  assert.deepEqual(r.breakdown, { freight_kop: 8_000_000, demurrage_kop: 180_000, penalty_kop: 250_000, billable_minutes: 90 });
  assert.equal(r.signal.type, 'PaymentAuthorized');
  assert.equal(r.signal.order_id, ORDER);
  assert.equal(r.signal.amount_kop, 7_930_000);
  assert.deepEqual(r.signal.doc_hashes, H);
  assert.equal(r.contract_version, CONTRACT_VERSION);
  // детерминизм: тот же вход → тот же выход
  assert.deepEqual(verifyAndAuthorize({ order_id: ORDER, state: readyState(), presented: { ...H }, claimed_amount_kop: 7_930_000 }, NOW), r);
});

test('режим «только наличие»: без presented и claimed сверяется наличие хэшей и формула', () => {
  const r = verifyAndAuthorize({ order_id: ORDER, state: readyState() }, NOW);
  assert.equal(r.ok, true);
  assert.equal(r.amount_kop, 7_930_000);
});

test('отказы с причинами', () => {
  const codes = (state, extra = {}) => {
    const r = verifyAndAuthorize({ order_id: ORDER, state, ...extra }, NOW);
    assert.equal(r.ok, false);
    assert.equal(r.decision, 'rejected');
    assert.equal(r.signal, undefined);
    return r.reasons.map((x) => x.code);
  };
  assert.deepEqual(codes(readyState({ doc_hashes: { etrn: H.etrn, upd: H.upd } })), ['MISSING_DOC_HASH']);
  const mm = verifyAndAuthorize({ order_id: ORDER, state: readyState(), presented: { ...H, upd: 'f'.repeat(64) } }, NOW);
  assert.deepEqual(mm.reasons, [{ code: 'HASH_MISMATCH', doc_type: 'upd', expected: H.upd, actual: 'f'.repeat(64) }]);
  assert.deepEqual(codes(readyState(), { presented: { etrn: H.etrn, upd: H.upd } }), ['HASH_MISMATCH']); // фото весов не предъявлено
  assert.deepEqual(codes(readyState(), { replica_doc_hashes: { ...H, etrn: '9'.repeat(64) } }), ['REPLICA_MISMATCH']);
  assert.deepEqual(codes(readyState({ status: 'in_transit' })), ['STATUS_NOT_UNLOADED']);
  assert.deepEqual(codes(readyState({ status: 'dispute' })), ['DISPUTED']);
  assert.deepEqual(codes(readyState({ status: 'paid' })), ['ALREADY_PAID']);
  assert.deepEqual(codes(readyState({ status: 'cancelled' })), ['CANCELLED']);
  assert.deepEqual(codes(readyState({ unloaded_at: null })), ['TIMELINE_MISSING']);
  assert.deepEqual(codes(readyState({ unloaded_at: '2026-12-05T07:00:00.000Z' })), ['TIMELINE_INVALID']);
  assert.deepEqual(codes(readyState({ terms: null })), ['MISSING_TERMS']);
  assert.deepEqual(codes(readyState(), { claimed_amount_kop: 7_930_001 }), ['AMOUNT_MISMATCH']);
  assert.deepEqual(codes(readyState({ terms: { freight_kop: 100, penalty_kop: 101, demurrage_rate_kop_per_hour: 0, free_minutes: 240 } })), ['PENALTY_EXCEEDS_AMOUNT']);
  assert.deepEqual(codes(readyState({ billable_minutes: 500, demurrage_minutes: 300 })), ['DEMURRAGE_INCONSISTENT']);
  // несколько причин сразу
  const many = codes(readyState({ status: 'loading', doc_hashes: {}, terms: null }));
  assert.ok(many.includes('STATUS_NOT_UNLOADED') && many.includes('MISSING_DOC_HASH') && many.includes('MISSING_TERMS'));
  assert.deepEqual(codes(null), ['INVALID_INPUT']);
});

test('повторная авторизация идемпотентна: прежняя сумма, без нового сигнала', () => {
  const state = readyState({ authorization: { amount_kop: 7_930_000, freight_kop: 8_000_000, demurrage_kop: 180_000, penalty_kop: 250_000, billable_minutes: 90, at: NOW } });
  const r = verifyAndAuthorize({ order_id: ORDER, state }, '2026-12-07T00:00:00.000Z');
  assert.equal(r.ok, true);
  assert.equal(r.duplicate, true);
  assert.equal(r.signal, null);
  assert.equal(r.amount_kop, 7_930_000);
  assert.equal(r.at, NOW);
});

test('foldOrderState: последняя запись каждого вида выигрывает, terms дополняются', () => {
  const at = '2026-12-05T10:00:00.000Z';
  const s = foldOrderState([
    { kind: 'terms', order_id: ORDER, at, freight_kop: 100, demurrage_rate_kop_per_hour: 60, free_minutes: 0 },
    { kind: 'document', order_id: ORDER, at, doc_type: 'etrn', doc_hash: H.etrn },
    { kind: 'document', order_id: ORDER, at, doc_type: 'etrn', doc_hash: H.upd },
    { kind: 'terms', order_id: ORDER, at, freight_kop: 200, penalty_kop: 5 },
    { kind: 'status', order_id: ORDER, at, status: 'in_transit' },
    { kind: 'demurrage', order_id: ORDER, at, demurrage_minutes: 30, billable_minutes: 15 },
    { kind: 'rejection', order_id: ORDER, at, reason_codes: ['MISSING_TERMS'], contract_version: 'rk-contract-1' },
  ]);
  assert.deepEqual(s.terms, { freight_kop: 200, demurrage_rate_kop_per_hour: 60, free_minutes: 0, penalty_kop: 5 });
  assert.equal(s.doc_hashes.etrn, H.upd);
  assert.equal(s.status, 'in_transit');
  assert.equal(s.billable_minutes, 15);
  assert.equal(s.rejections, 1);
});
