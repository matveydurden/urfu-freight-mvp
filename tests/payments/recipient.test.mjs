import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateRecipient, accountKeyValid, withControlKey, innValid, luhnValid } from '../../src/modules/payments/lib/recipient.mjs';
import { makeEnv, CUSTOMER, CARRIER_OOO, CARRIER_IP, BIK, makeInn12 } from './helpers.mjs';

const forbidden = (e) => e.code === 'RECIPIENT_FORBIDDEN' && e.statusCode === 422;
const invalid = (e) => e.code === 'RECIPIENT_INVALID';

test('ООО и ИП с корректным р/с проходят проверку', () => {
  assert.equal(validateRecipient(CARRIER_OOO).legalForm, 'OOO');
  assert.equal(validateRecipient(CARRIER_IP).legalForm, 'IP');
  assert.equal(validateRecipient({ ...CARRIER_OOO, legalForm: 'ООО' }).legalForm, 'OOO');
  assert.ok(accountKeyValid(BIK, CARRIER_OOO.account));
  assert.ok(innValid(CARRIER_IP.inn));
});

test('выплата на карту физлица — отказ RECIPIENT_FORBIDDEN', () => {
  assert.throws(() => validateRecipient({ ...CARRIER_IP, account: '4276 3800 1234 5674' }), forbidden); // Luhn-валидный номер карты
  assert.throws(() => validateRecipient({ ...CARRIER_OOO, account: '2200700000000004' }), forbidden);
  assert.ok(luhnValid('4276380012345679'));
  assert.throws(() => validateRecipient({ ...CARRIER_IP, account: '4276380012345679' }), forbidden); // валидная карта
  assert.throws(() => validateRecipient({ ...CARRIER_IP, account: '4276-3800-1234-5679' }), forbidden);
});

test('счёт физлица 40817/40820 — отказ, даже если указано «ИП»', () => {
  assert.throws(() => validateRecipient({ ...CARRIER_IP, account: withControlKey(BIK, '40817810000000001111') }), forbidden);
  assert.throws(() => validateRecipient({ ...CARRIER_IP, account: withControlKey(BIK, '40820810000000001111') }), forbidden);
});

test('физлицо / самозанятый как получатель — отказ', () => {
  assert.throws(() => validateRecipient({ ...CARRIER_IP, legalForm: 'FL' }), forbidden);
  assert.throws(() => validateRecipient({ ...CARRIER_IP, legalForm: 'самозанятый' }), forbidden);
});

test('кривые реквизиты — RECIPIENT_INVALID', () => {
  assert.throws(() => validateRecipient({ ...CARRIER_OOO, account: CARRIER_IP.account }), invalid); // ООО со счётом 40802
  assert.throws(() => validateRecipient({ ...CARRIER_IP, account: CARRIER_OOO.account }), invalid); // ИП со счётом 40702
  assert.throws(() => validateRecipient({ ...CARRIER_OOO, account: '40702810000000001235' }), invalid); // ключ не сходится
  assert.throws(() => validateRecipient({ ...CARRIER_OOO, inn: '6671000020' }), invalid);
  assert.throws(() => validateRecipient({ ...CARRIER_OOO, inn: makeInn12() }), invalid); // ИНН ИП у ООО
  assert.throws(() => validateRecipient({ ...CARRIER_OOO, bik: '123' }), invalid);
  assert.throws(() => validateRecipient({ ...CARRIER_OOO, legalForm: 'NKO' }), invalid);
  assert.throws(() => validateRecipient(null), invalid);
});

test('сервис: привязка карты физлица к рейсу отклоняется, событие в аудите', async () => {
  const env = makeEnv();
  await env.service.reserve('o-r', { freightRub: 1000, tariff: 'start', customerId: 'c' }, CUSTOMER);
  await assert.rejects(env.service.setCarrier('o-r', { carrier: { ...CARRIER_IP, account: '4276380012345679' } }), forbidden);
  const a = await env.service.listAudit({ orderId: 'o-r' });
  assert.ok(a.some((x) => x.action === 'carrier_rejected'));
  assert.equal((await env.service.raw('o-r')).carrier, null);
});

test('сервис: если реквизиты подменили на физлицо после привязки — расщепление не уходит в банк', async () => {
  const env = makeEnv();
  await env.service.reserve('o-r2', { freightRub: 1000, tariff: 'start', customerId: 'c', carrier: CARRIER_OOO }, CUSTOMER);
  await env.repo.updatePayment('o-r2', { carrier: { ...CARRIER_OOO, legalForm: 'FL' } }); // прямая порча данных
  await env.service.markUnloaded('o-r2');
  const r = await env.service.accept('o-r2', {}, CUSTOMER);
  assert.equal(r.settle.settled, false);
  assert.equal(r.settle.error.code, 'RECIPIENT_FORBIDDEN');
  assert.equal(env.bank.mock.stats.calls.split ?? 0, 0);
  assert.equal((await env.service.raw('o-r2')).status, 'accepted');
});

test('мок банка сам отклоняет выплату на счёт физлица (второй рубеж)', async () => {
  const env = makeEnv();
  const r = await env.bank.reserve({ idempotencyKey: 'k1', orderId: 'x', payerId: 'p', amountKop: 100 });
  await env.bank.confirm({ idempotencyKey: 'k2', dealId: r.dealId });
  await assert.rejects(
    env.bank.split({ idempotencyKey: 'k3', dealId: r.dealId, legs: [{ kind: 'carrier', amountKop: 100, recipient: { account: '40817810000000001111' } }] }),
    (e) => e.code === 'INVALID_RECIPIENT',
  );
});
