import test from 'node:test';
import assert from 'node:assert/strict';
import { validateInn, completeInn, normalizeInn } from '../../src/modules/onboarding/inn.mjs';
import { mockLookup, MOCK_FIXTURES, MOCK_NOT_FOUND_INN } from '../../src/modules/onboarding/adapters/inn-mock.mjs';
import { mapDadataParty } from '../../src/modules/onboarding/adapters/dadata.mjs';
import { mapFocusReq } from '../../src/modules/onboarding/adapters/kontur-focus.mjs';
import { assessKyc, DEBT_REVIEW_THRESHOLD_KOP, DEBT_FAIL_THRESHOLD_KOP } from '../../src/modules/onboarding/kyc.mjs';

test('ИНН: известные валидные значения (10 и 12 цифр)', () => {
  // Публичные реквизиты: ПАО Сбербанк, ПАО «Газпром», пример ИНН физлица из документации ФНС
  assert.deepEqual(validateInn('7707083893'), { ok: true, inn: '7707083893', type: 'legal' });
  assert.equal(validateInn('7736050003').ok, true);
  assert.deepEqual(validateInn('500100732259'), { ok: true, inn: '500100732259', type: 'individual' });
});

test('ИНН: контрольная сумма — изменение любой цифры ломает проверку', () => {
  const inn = '7707083893';
  for (let i = 0; i < 10; i++) {
    const d = (Number(inn[i]) + 1) % 10;
    const broken = inn.slice(0, i) + d + inn.slice(i + 1);
    if (broken.startsWith('00')) continue;
    assert.equal(validateInn(broken).ok, false, broken);
  }
  assert.match(validateInn('500100732258').error, /контрольная/);
  assert.match(validateInn('500100732249').error, /контрольная/);
});

test('ИНН: длина, символы, пустое, нули', () => {
  assert.match(validateInn('').error, /не указан/);
  assert.match(validateInn('77070838').error, /10 .* или 12/);
  assert.match(validateInn('77070838931').error, /сейчас 11/);
  assert.match(validateInn('7707O83893').error, /только из цифр/);
  assert.equal(validateInn('0000000000').ok, false);
  assert.equal(validateInn(null).ok, false);
});

test('ИНН: пробелы и дефисы из выгрузок нормализуются', () => {
  assert.equal(normalizeInn(' 7707-083 893 '), '7707083893');
  assert.equal(validateInn('7707 083 893').ok, true);
});

test('completeInn генерирует валидные ИНН обоих типов', () => {
  for (const p of ['667100001', '745100003', '123456789']) assert.equal(validateInn(completeInn(p)).type, 'legal');
  for (const p of ['6612345678', '7400000001']) assert.equal(validateInn(completeInn(p)).type, 'individual');
  assert.throws(() => completeInn('12345'));
});

test('Мок проверки: детерминирован, фикстуры, «не найден»', () => {
  const inn = completeInn('667155555');
  assert.deepEqual(mockLookup(inn), mockLookup(inn));
  assert.equal(mockLookup(inn).found, true);
  assert.equal(mockLookup(MOCK_NOT_FOUND_INN).found, false);
  const bad = Object.entries(MOCK_FIXTURES).find(([, v]) => v.status === 'liquidated')[0];
  assert.equal(assessKyc(mockLookup(bad)).kyc_status, 'failed');
  const ip = mockLookup(completeInn('6612345678'));
  assert.equal(ip.type, 'individual');
  assert.match(ip.name, /^ИП /);
  for (const k of Object.keys(MOCK_FIXTURES)) assert.equal(validateInn(k).ok, true, k);
});

test('KYC: пороги долгов (граничные значения)', () => {
  const base = { found: true, status: 'active', vat: 'vat', debts_kop: 0, penalties_kop: 0, okved_main: '49.41' };
  assert.equal(assessKyc(base).kyc_status, 'passed');
  assert.equal(assessKyc({ ...base, debts_kop: DEBT_REVIEW_THRESHOLD_KOP - 1 }).kyc_status, 'passed');
  assert.equal(assessKyc({ ...base, debts_kop: DEBT_REVIEW_THRESHOLD_KOP }).kyc_status, 'manual_review');
  assert.equal(assessKyc({ ...base, debts_kop: DEBT_FAIL_THRESHOLD_KOP - 1 }).kyc_status, 'manual_review');
  assert.equal(assessKyc({ ...base, debts_kop: DEBT_FAIL_THRESHOLD_KOP }).kyc_status, 'failed');
  assert.equal(assessKyc({ ...base, status: 'liquidating' }).kyc_status, 'manual_review');
  assert.equal(assessKyc({ ...base, status: 'bankrupt' }).kyc_status, 'failed');
  assert.equal(assessKyc({ found: false }).kyc_status, 'failed');
  assert.ok(assessKyc({ ...base, vat: null }).warnings.some((w) => /НДС/.test(w)));
});

test('DaData: маппинг статуса, НДС и долгов', () => {
  const r = mapDadataParty('7707083893', {
    suggestions: [{ value: 'ООО «Тест»', data: { type: 'LEGAL', name: { short_with_opf: 'ООО «Тест»' }, ogrn: '1027700132195', okved: '49.41',
      state: { status: 'ACTIVE', registration_date: 1029456000000 }, address: { value: 'г Екатеринбург', data: { region_kladr_id: '6600000000000', city: 'Екатеринбург' } },
      finance: { tax_system: 'USN', debt: 1234.5, penalty: 10 } } }],
  });
  assert.equal(r.status, 'active');
  assert.equal(r.vat, 'no_vat');
  assert.equal(r.debts_kop, 123450);
  assert.equal(r.penalties_kop, 1000);
  assert.equal(r.region_code, '66');
  assert.equal(mapDadataParty('1', { suggestions: [] }).found, false);
  const noFin = mapDadataParty('7707083893', { suggestions: [{ value: 'x', data: { state: { status: 'LIQUIDATED' } } }] });
  assert.equal(noFin.status, 'liquidated');
  assert.equal(noFin.vat, null);
  assert.equal(noFin.debts_kop, null);
});

test('Контур.Фокус: маппинг статусов', () => {
  assert.equal(mapFocusReq('7707083893', [{ ogrn: '1', UL: { legalName: { short: 'ООО «А»' }, status: { statusString: 'Действующее' } } }]).status, 'active');
  assert.equal(mapFocusReq('7707083893', [{ UL: { status: { dissolved: true } } }]).status, 'liquidated');
  assert.equal(mapFocusReq('7707083893', [{ UL: { status: { dissolving: true } } }]).status, 'liquidating');
  assert.equal(mapFocusReq('500100732259', [{ IP: { fio: 'Иванов И. И.' } }]).type, 'individual');
  assert.equal(mapFocusReq('7707083893', []).found, false);
});
