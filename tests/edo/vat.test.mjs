// Расчёт НДС в УПД по данным KYC: «в том числе» / «сверху», округление по строкам, режимы НДС.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveVat, vatOnAmount, buildUpdLines, computeUpd } from '../../src/modules/edo/lib/vat.mjs';
import { kopToWords, formatKop, numberToWords } from '../../src/modules/edo/lib/money.mjs';
import { buildDocData } from '../../src/modules/edo/lib/documents.mjs';
import { demoFixtures } from '../../src/modules/edo/sources.mjs';

test('режим НДС из KYC: плательщик → базовая 22 %, «без НДС» → статус УПД 2, кастомная ставка УСН 5 %/7 %', () => {
  assert.deepEqual(resolveVat({ tax_regime: 'vat' }), { mode: 'vat', rate: 22, label: '22%', updStatus: 1 });
  assert.deepEqual(resolveVat({ tax_regime: 'no_vat' }), { mode: 'no_vat', rate: null, label: 'Без НДС', updStatus: 2 });
  assert.equal(resolveVat({ tax_regime: 'vat', kyc_result: { vat_rate: 5 } }).rate, 5);
  assert.equal(resolveVat({ tax_regime: 'vat', meta: { vat_rate: 7 } }).rate, 7);
  assert.equal(resolveVat({ tax_regime: 'vat', kyc_result: { vat_rate: 13 } }).rate, 22, 'недопустимая ставка из KYC игнорируется');
  assert.equal(resolveVat({ tax_regime: 'vat' }, { baseRate: 20 }).rate, 20, 'базовая ставка берётся из конфигурации');
  assert.equal(resolveVat({ tax_regime: null, kyc_result: { vat: 'vat' } }).rate, 22, 'режим из kyc_result.vat (onboarding)');
  assert.equal(resolveVat({ kyc_result: { vat: 'no_vat' } }).mode, 'no_vat');
  const unknown = resolveVat({});
  assert.equal(unknown.mode, 'no_vat');
  assert.match(unknown.warning, /не определён/);
});

test('НДС «в том числе» и «сверху», копейки, округление половина вверх', () => {
  assert.deepEqual(vatOnAmount(4_500_000, 22), { net: 3_688_525, vat: 811_475, gross: 4_500_000 });
  assert.deepEqual(vatOnAmount(100_000, 22, { included: false }), { net: 100_000, vat: 22_000, gross: 122_000 });
  assert.deepEqual(vatOnAmount(12_200, 22), { net: 10_000, vat: 2_200, gross: 12_200 });
  assert.equal(vatOnAmount(3, 20).vat, 1, '3 × 20/120 = 0,5 коп. → 1');
  assert.equal(vatOnAmount(10, 5, { included: false }).vat, 1, '10 × 5 % = 0,5 коп. → 1');
  assert.equal(vatOnAmount(9, 5, { included: false }).vat, 0, '0,45 коп. → 0');
  assert.deepEqual(vatOnAmount(500_000, null), { net: 500_000, vat: 0, gross: 500_000 });
  assert.deepEqual(vatOnAmount(500_000, 0), { net: 500_000, vat: 0, gross: 500_000 });
  assert.throws(() => vatOnAmount(10.5, 22), TypeError);
  assert.throws(() => vatOnAmount(-1, 22), RangeError);
});

test('итоги УПД — сумма округлённых строк (не пересчёт от итога)', () => {
  const r = computeUpd([{ name: 'a', amount: 3 }, { name: 'b', amount: 3 }], { mode: 'vat', rate: 20, label: '20%' });
  assert.deepEqual(r.rows.map((x) => x.vat), [1, 1]);
  assert.equal(r.totals.vat, 2);
  assert.equal(r.totals.gross, 6);
  assert.equal(r.totals.net, 4);
});

test('строки УПД из рейса: фрахт − штраф + простой = total_kop; плательщик НДС 22 %', () => {
  const order = { id: 'o', number: 'РК-1', from_city: 'Екатеринбург', to_city: 'Пермь', freight_kop: 3_000_000, penalty_kop: 100_000, downtime_kop: 250_000, downtime_billable_minutes: 150 };
  const lines = buildUpdLines(order);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].amount, 2_900_000);
  assert.match(lines[0].name, /уменьшена на сумму штрафа/);
  assert.match(lines[1].name, /2 ч 30 мин/);
  const upd = computeUpd(lines, resolveVat({ tax_regime: 'vat' }));
  assert.equal(upd.totals.gross, 3_150_000);
  assert.equal(upd.totals.vat, vatOnAmount(2_900_000, 22).vat + vatOnAmount(250_000, 22).vat);
  assert.equal(upd.totals.net + upd.totals.vat, upd.totals.gross);
  assert.throws(() => buildUpdLines({ ...order, penalty_kop: 4_000_000 }), RangeError);
});

test('данные УПД по KYC перевозчика: ИП без НДС → «Без НДС», ООО-плательщик → 22 %', () => {
  const f = demoFixtures();
  const noVat = buildDocData({ order: f.order, customer: f.customer, carrier: f.carrier, platform: f.platform }, { issuedAt: new Date('2026-12-05T00:00:00Z') });
  assert.equal(noVat.upd.vat.label, 'Без НДС');
  assert.equal(noVat.upd.vat.updStatus, 2);
  assert.equal(noVat.upd.totals.vat, 0);
  assert.equal(noVat.upd.totals.gross, f.order.total_kop);
  const withVat = buildDocData({ order: f.order, customer: f.customer, carrier: f.carrierVat, platform: f.platform }, { issuedAt: new Date('2026-12-05T00:00:00Z') });
  assert.equal(withVat.upd.vat.rate, 22);
  assert.equal(withVat.upd.totals.gross, f.order.total_kop);
  assert.equal(withVat.upd.totals.vat, vatOnAmount(4_500_000, 22).vat + vatOnAmount(150_000, 22).vat);
  // НДС «сверху» (EDO_PRICES_INCLUDE_VAT=0)
  const extra = buildDocData({ order: f.order, customer: f.customer, carrier: f.carrierVat, platform: f.platform }, { pricesIncludeVat: false });
  assert.equal(extra.upd.totals.net, f.order.total_kop);
  assert.equal(extra.upd.totals.gross, f.order.total_kop + extra.upd.totals.vat);
  // вознаграждение платформы: 3 % от фрахта, НДС 22 % в т. ч.
  assert.equal(withVat.commission.amount, 135_000);
  assert.equal(withVat.commission.vat, vatOnAmount(135_000, 22).vat);
});

test('сумма прописью и форматирование', () => {
  assert.equal(kopToWords(4_650_000), 'Сорок шесть тысяч пятьсот рублей 00 копеек');
  assert.equal(kopToWords(2_110_101), 'Двадцать одна тысяча сто один рубль 01 копейка');
  assert.equal(kopToWords(200_222), 'Две тысячи два рубля 22 копейки');
  assert.equal(numberToWords(1_002_000), 'один миллион две тысячи');
  assert.equal(formatKop(123_456_789), '1 234 567,89');
  assert.equal(formatKop(5), '0,05');
});
