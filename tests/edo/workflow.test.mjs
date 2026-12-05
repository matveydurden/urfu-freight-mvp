// Переходы титулов ЭТрН Т1–Т4, порядок подписей, отказ и исправление.
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertCanSign, assertCanReject, assertCanCorrect, statusAfter, nextStep, signatureSummary } from '../../src/modules/edo/lib/workflow.mjs';
import { makeEnv, docByKind } from './helpers.mjs';

const doc = (status = 'draft') => ({ id: 'd1', kind: 'etrn', status });
const sig = (step) => ({ document_id: 'd1', step });

test('чистые правила: Т1 → Т2 → Т3 → Т4 строго по порядку и по ролям', () => {
  assert.equal(assertCanSign(doc(), [], 'customer').code, 'T1');
  assert.throws(() => assertCanSign(doc(), [], 'carrier'), (e) => e.statusCode === 403);
  assert.throws(() => assertCanSign(doc(), [], 'customer', 'T2'), (e) => e.statusCode === 409 && /раньше/.test(e.message));
  assert.equal(assertCanSign(doc('sent'), [sig('T1')], 'carrier').code, 'T2');
  assert.throws(() => assertCanSign(doc('sent'), [sig('T1')], 'customer'), (e) => e.statusCode === 403);
  assert.equal(assertCanSign(doc('accepted'), [sig('T1'), sig('T2')], 'carrier', 'T3').code, 'T3');
  assert.equal(assertCanSign(doc('arrived'), [sig('T1'), sig('T2'), sig('T3')], 'customer').code, 'T4');
  assert.throws(() => assertCanSign(doc('signed'), ['T1', 'T2', 'T3', 'T4'].map(sig), 'customer'), (e) => e.statusCode === 409);
  assert.throws(() => assertCanSign(doc('sent'), [sig('T1')], 'customer', 'T1'), (e) => /уже подписано/.test(e.message));
  assert.throws(() => assertCanSign(doc('sent'), [sig('T1')], 'carrier', 'T9'), (e) => e.statusCode === 400);
});

test('статусы ЭТрН по титулам', () => {
  assert.equal(statusAfter('etrn', []), 'draft');
  assert.equal(statusAfter('etrn', [sig('T1')]), 'sent');
  assert.equal(statusAfter('etrn', [sig('T1'), sig('T2')]), 'accepted');
  assert.equal(statusAfter('etrn', [sig('T1'), sig('T2'), sig('T3')]), 'arrived');
  assert.equal(statusAfter('etrn', ['T1', 'T2', 'T3', 'T4'].map(sig)), 'signed');
  assert.equal(statusAfter('upd', [{ step: 'seller' }]), 'partially_signed');
  assert.equal(statusAfter('weigh_photo', []), 'uploaded');
  assert.equal(nextStep('etrn', [sig('T1')]).code, 'T2');
  const sum = signatureSummary('etrn', [sig('T1')]);
  assert.deepEqual(sum.map((s) => [s.step, s.signed, s.next]), [['T1', true, false], ['T2', false, true], ['T3', false, false], ['T4', false, false]]);
});

test('отказ: только сторона следующего титула и только после Т1; исправление — автор или админ', () => {
  assert.throws(() => assertCanReject(doc(), [], 'carrier'), (e) => e.statusCode === 409);
  assert.equal(assertCanReject(doc('sent'), [sig('T1')], 'carrier').code, 'T2');
  assert.throws(() => assertCanReject(doc('sent'), [sig('T1')], 'customer'), (e) => e.statusCode === 403);
  assert.equal(assertCanReject(doc('arrived'), ['T1', 'T2', 'T3'].map(sig), 'customer').code, 'T4');
  assert.throws(() => assertCanSign(doc('rejected'), [sig('T1')], 'carrier'), (e) => e.statusCode === 409 && /исправление/.test(e.message));
  assert.ok(assertCanCorrect(doc('rejected'), 'customer'));
  assert.ok(assertCanCorrect(doc('rejected'), 'admin'));
  assert.throws(() => assertCanCorrect(doc('rejected'), 'carrier'), (e) => e.statusCode === 403);
  assert.throws(() => assertCanCorrect(doc('superseded'), 'customer'), (e) => e.statusCode === 409);
});

test('сервис: полный цикл Т1–Т4 с событиями document.signed и квитанциями оператора', async () => {
  const env = makeEnv();
  const { service, users, emitted } = env;
  const gen = await service.generate(users.customer, env.orderId);
  assert.deepEqual(gen.created.map((d) => d.kind).sort(), ['agent_report', 'contract', 'etrn', 'invoice', 'upd']);
  let etrn = await docByKind(env, 'etrn');
  assert.equal(etrn.status, 'draft');
  assert.match(etrn.provider_doc_id, /^KL-[0-9A-F]{12}$/);
  assert.equal(etrn.next_step.code, 'T1');

  // перевозчик не может подписать Т1
  await assert.rejects(service.sign(users.carrier, etrn.id), (e) => e.statusCode === 403);
  const r1 = await service.sign(users.customer, etrn.id, { step: 'T1' });
  assert.equal(r1.document.status, 'sent');
  assert.equal(r1.operator.status, 'delivered');
  assert.ok(r1.operator.receipts.some((x) => x.code === 'gis_epd'));
  await assert.rejects(service.sign(users.carrier, etrn.id, { step: 'T3' }), (e) => e.statusCode === 409);
  const r2 = await service.sign(users.carrier, etrn.id, { step: 'T2', payload: { weight_t: 19.8, seals: 'ПЛ-0042' } });
  assert.equal(r2.document.status, 'accepted');
  assert.equal(r2.signature.payload.weight_t, 19.8);
  assert.match(r2.signature.payload.title_sha256, /^[0-9a-f]{64}$/);
  env.clock.advance(5 * 3600e3);
  const r3 = await service.sign(users.carrier, etrn.id, { step: 'T3' });
  assert.equal(r3.document.status, 'arrived');
  const r4 = await service.sign(users.customer, etrn.id, { step: 'T4', payload: { remarks: 'Без замечаний' } });
  assert.equal(r4.document.status, 'signed');
  assert.ok(r4.operator.receipts.some((x) => x.code === 'completed'));

  // document.signed — один раз, когда ЭТрН подписана всеми (после Т4): хэш уходит в DLT
  const signedEvents = emitted.filter((e) => e.type === 'document.signed' && e.payload.kind === 'etrn');
  assert.equal(signedEvents.length, 1);
  const e = signedEvents[0].payload;
  assert.equal(e.step, 'T4');
  assert.deepEqual(e.steps, ['T1', 'T2', 'T3', 'T4']);
  assert.equal(e.order_id, env.orderId);
  assert.equal(e.doc_type, 'etrn');
  assert.equal(e.sha256, etrn.sha256);
  assert.equal(e.doc_hash, etrn.sha256);
  assert.match(e.signed_hash, /^[0-9a-f]{64}$/);
  assert.equal(e.fully_signed, true);
  // повторная подпись невозможна
  await assert.rejects(service.sign(users.customer, etrn.id), (e) => e.statusCode === 409);
});

test('сервис: отказ на Т2 → исправление (новая версия v2, v1 заменена) → цикл заново', async () => {
  const env = makeEnv();
  const { service, users } = env;
  await service.generate(users.customer, env.orderId, { kinds: ['etrn'] });
  const v1 = await docByKind(env, 'etrn');
  await service.sign(users.customer, v1.id);
  await assert.rejects(service.reject(users.carrier, v1.id, {}), (e) => e.statusCode === 400);
  const rej = await service.reject(users.carrier, v1.id, { reason: 'Масса груза не совпадает с фактической' });
  assert.equal(rej.document.status, 'rejected');
  assert.equal(rej.document.rejection.step, 'T2');
  await assert.rejects(service.sign(users.carrier, v1.id), (e) => e.statusCode === 409);
  await assert.rejects(service.correct(users.carrier, v1.id, { reason: 'хочу' }), (e) => e.statusCode === 403);
  await assert.rejects(service.correct(users.customer, v1.id, { reason: 'Исправлена масса', overrides: { freight_kop: 1 } }), (e) => e.statusCode === 400);
  const c = await service.correct(users.customer, v1.id, { reason: 'Исправлена масса', overrides: { cargo_weight_t: 20.4 } });
  assert.equal(c.document.version, 2);
  assert.equal(c.superseded, v1.id);
  assert.notEqual(c.document.sha256, v1.sha256);
  const card = await service.card(users.customer, env.orderId);
  const etrn = card.documents.find((d) => d.kind === 'etrn');
  assert.equal(etrn.version, 2);
  assert.deepEqual(etrn.versions.map((v) => [v.version, v.status]), [[2, 'draft'], [1, 'superseded']]);
  await assert.rejects(service.sign(users.customer, v1.id), (e) => e.statusCode === 409);
  // в XML v2 — новая масса и сведения об исправлении
  const xml = (await service.download(users.customer, etrn.id)).data.toString('utf8');
  assert.match(xml, /МассаБрутто="20.4"/);
  assert.match(xml, /<Исправление НомИспр="1" ОснИспр="Исправлена масса"\/>/);
  for (const [u, step] of [['customer', 'T1'], ['carrier', 'T2'], ['carrier', 'T3'], ['customer', 'T4']]) await service.sign(users[u], etrn.id, { step });
  assert.equal((await docByKind(env, 'etrn')).status, 'signed');
});

test('УПД: продавец (перевозчик) → покупатель (заказчик); отчёт агента: админ → заказчик', async () => {
  const env = makeEnv();
  const { service, users } = env;
  await service.generate(users.admin, env.orderId);
  const upd = await docByKind(env, 'upd');
  await assert.rejects(service.sign(users.customer, upd.id), (e) => e.statusCode === 403);
  const s1 = await service.sign(users.carrier, upd.id);
  assert.equal(s1.document.status, 'partially_signed');
  assert.equal(env.emitted.filter((e) => e.type === 'document.signed').length, 0, 'частично подписанный УПД в DLT не уходит');
  const s2 = await service.sign(users.customer, upd.id);
  assert.equal(s2.document.status, 'signed');
  const ev = env.emitted.filter((e) => e.type === 'document.signed');
  assert.deepEqual(ev.map((e) => [e.payload.doc_type, e.payload.doc_hash]), [['upd', upd.sha256]]);
  const ar = await docByKind(env, 'agent_report');
  await assert.rejects(service.sign(users.customer, ar.id), (e) => e.statusCode === 403);
  await service.sign(users.admin, ar.id);
  assert.equal((await service.sign(users.customer, ar.id)).document.status, 'signed');
});

test('генерация УПД/счёта/отчёта только после выгрузки; без перевозчика — 409', async () => {
  const env = makeEnv();
  env.sources.patchOrder(env.orderId, { status: 'in_transit' });
  const r = await env.service.generate(env.users.customer, env.orderId);
  assert.deepEqual(r.created.map((d) => d.kind).sort(), ['contract', 'etrn']);
  assert.deepEqual(r.skipped.map((s) => s.kind).sort(), ['agent_report', 'invoice', 'upd']);
  env.sources.patchOrder(env.orderId, { carrier_org_id: null });
  await assert.rejects(env.service.generate(env.users.admin, env.orderId), (e) => e.statusCode === 409);
});
