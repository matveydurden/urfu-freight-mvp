// Пакет 115-ФЗ (ZIP): распаковка и сверка хэшей с manifest и реестром, подмена файла, права ролей,
// сбой оператора ИС ЭПД → отложенная отправка → повтор, ручной fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readZip, createZip } from '../../src/modules/edo/lib/zip.mjs';
import { sha256Hex, canonicalJson } from '../../src/modules/edo/lib/util.mjs';
import { makeEnv, docByKind } from './helpers.mjs';

const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64');

async function signedOrder() {
  const env = makeEnv();
  const { service, users } = env;
  await service.generate(users.customer, env.orderId);
  const etrn = await docByKind(env, 'etrn');
  for (const [u, step] of [['customer', 'T1'], ['carrier', 'T2'], ['carrier', 'T3'], ['customer', 'T4']]) await service.sign(users[u], etrn.id, { step });
  const upd = await docByKind(env, 'upd');
  await service.sign(users.carrier, upd.id);
  await service.sign(users.customer, upd.id);
  await service.uploadPhoto(users.carrier, env.orderId, { filename: 'scale.jpg', contentType: 'image/jpeg', dataBase64: JPEG.toString('base64') });
  return env;
}

test('ZIP 115-ФЗ: распаковать, все хэши совпадают с manifest и с реестром документов', async () => {
  const env = await signedOrder();
  const { service, users } = env;
  const { zip, manifest, filename } = await service.buildPackage(users.customer, env.orderId);
  assert.match(filename, /^115-FZ_РК-1001\.zip$/);
  const files = new Map(readZip(zip).map((e) => [e.name, e.data]));
  const m = JSON.parse(files.get('manifest.json').toString('utf8'));
  assert.deepEqual(m, JSON.parse(JSON.stringify(manifest)));
  assert.equal(files.get('manifest.sha256').toString().split(' ')[0], sha256Hex(files.get('manifest.json')));
  assert.equal(m.integrity.ok, true);
  for (const f of m.files) {
    assert.ok(files.has(f.path), `в архиве есть ${f.path}`);
    assert.equal(sha256Hex(files.get(f.path)), f.sha256, `хэш ${f.path}`);
    if (f.stored_sha256) assert.equal(f.sha256, f.stored_sha256);
  }
  // состав пакета
  const names = [...files.keys()];
  for (const p of ['documents/contract-v1.pdf', 'documents/etrn-v1.xml', 'documents/etrn-v1.pdf', 'documents/etrn-v1.T2.xml', 'documents/etrn-v1.T4.xml', 'documents/upd-v1.pdf', 'documents/invoice-v1.pdf', 'documents/agent_report-v1.pdf', 'photos/weigh_photo-v1.jpg', 'signatures/etrn-v1.T1.sig.json', 'signatures/upd-v1.buyer.sig.json', 'gps/track.csv', 'gps/track.geojson', 'kyc/kyc-extract.json', 'README.txt']) {
    assert.ok(names.includes(p), `нет ${p}`);
  }
  // хэши документов в manifest = хэши в реестре (то, что уходит в DLT)
  const hashes = await service.hashes(users.observer, env.orderId);
  for (const d of hashes.documents) assert.equal(m.documents.find((x) => x.kind === d.kind && x.version === d.version).sha256, d.sha256);
  // подпись в .sig.json ссылается на хэш документа
  const sig = JSON.parse(files.get('signatures/etrn-v1.T2.sig.json').toString());
  assert.equal(sig.message.sha256, m.documents.find((d) => d.kind === 'etrn').sha256);
  assert.equal(sha256Hex(canonicalJson(sig.message)), sig.signed_hash);
  // GPS-лог без ПДн, KYC обезличен
  const csv = files.get('gps/track.csv').toString();
  assert.match(csv.split('\n')[0], /^captured_at_utc,received_at_utc,type,lat,lon/);
  assert.equal(csv.trim().split('\n').length, 1 + env.f.telemetry.length);
  assert.doesNotMatch(csv, /\+7900|user_phone/);
  const geo = JSON.parse(files.get('gps/track.geojson').toString());
  assert.equal(geo.features[0].geometry.type, 'LineString');
  assert.equal(geo.features[0].geometry.coordinates.length, 13);
  const kyc = files.get('kyc/kyc-extract.json').toString();
  const k = JSON.parse(kyc);
  assert.equal(k.parties[0].inn, env.f.customer.inn);
  assert.equal(k.parties[1].tax_regime_label, 'Без НДС');
  assert.equal(k.driver.initials, 'Кузнецов А. П.');
  assert.deepEqual(Object.keys(k.driver).sort(), ['id', 'initials'], 'о водителе — только инициалы (наименование ИП — публичные данные ЕГРИП, остаётся)');
  assert.match(k.parties[0].bank.account_masked, /^40702 •••• 0011$/);
  for (const leak of ['+7 900', 'buh@iset', 'kuznetsov@', 'Сидоров', '+7 343', '40702810000000000011', '9900123456']) assert.ok(!kyc.includes(leak), `утечка ПДн в выписке: ${leak}`);
  // проверка пакета обратно
  const v = await service.verifyZip(users.customer, zip);
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.equal(v.registry.ok, true);
});

test('проверка ZIP ловит подмену файла и несоответствие реестру', async () => {
  const env = await signedOrder();
  const { service, users } = env;
  const { zip } = await service.buildPackage(users.admin, env.orderId);
  const entries = readZip(zip).map((e) => ({ name: e.name, data: e.name === 'documents/upd-v1.pdf' ? Buffer.concat([e.data, Buffer.from('%tamper')]) : e.data }));
  const bad = await service.verifyZip(users.customer, createZip(entries));
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.problems.map((p) => p.path), ['documents/upd-v1.pdf']);
  const extra = await service.verifyZip(users.customer, createZip([...readZip(zip).map((e) => ({ name: e.name, data: e.data })), { name: 'evil.txt', data: 'x' }]));
  assert.ok(extra.problems.some((p) => p.path === 'evil.txt'));
  assert.equal((await service.verifyZip(users.customer, Buffer.from('not a zip'))).ok, false);
});

test('целостность: подмена файла в хранилище → подпись и ZIP запрещены, verify показывает расхождение', async () => {
  const env = makeEnv();
  const { service, users, storage } = env;
  await service.generate(users.customer, env.orderId);
  const upd = await docByKind(env, 'upd');
  assert.equal((await service.verify(users.customer, env.orderId)).ok, true);
  await storage.putObject({ key: upd.storage_key, body: Buffer.from('%PDF-1.7 подделка'), contentType: 'application/pdf' });
  const v = await service.verify(users.customer, env.orderId);
  assert.equal(v.ok, false);
  assert.deepEqual(v.mismatches.map((x) => x.path), ['documents/upd-v1.pdf']);
  await assert.rejects(service.sign(users.carrier, upd.id), (e) => e.statusCode === 409 && /Целостность/.test(e.message));
  await assert.rejects(service.buildPackage(users.customer, env.orderId), (e) => e.statusCode === 409 && e.extra.mismatches.length === 1);
  await assert.rejects(service.download(users.customer, upd.id), (e) => e.statusCode === 409);
  // админ может собрать пакет с пометкой о расхождении
  const forced = await service.buildPackage(users.admin, env.orderId, { allowMismatch: true });
  assert.equal(forced.manifest.integrity.ok, false);
  // заказчику allow_mismatch не помогает
  await assert.rejects(service.buildPackage(users.customer, env.orderId, { allowMismatch: true }), (e) => e.statusCode === 409);
});

test('права: наблюдатель — только хэши; перевозчик — без ZIP; чужие рейсы скрыты', async () => {
  const env = await signedOrder();
  const { service, users } = env;
  const obs = await service.card(users.observer, env.orderId);
  assert.equal(obs.hashes_only, true);
  assert.ok(obs.documents.length >= 6);
  const json = JSON.stringify(obs);
  for (const leak of [env.f.customer.name, env.f.carrier.inn, 'storage_key', 'Челябинск', 'certificate']) assert.ok(!json.includes(leak), `наблюдателю утекло: ${leak}`);
  assert.ok(obs.documents.every((d) => /^[0-9a-f]{64}$/.test(d.sha256)));
  await assert.rejects(service.buildPackage(users.observer, env.orderId), (e) => e.statusCode === 403);
  const anyDoc = (await docByKind(env, 'upd')).id;
  await assert.rejects(service.download(users.observer, anyDoc), (e) => e.statusCode === 403);
  await assert.rejects(service.generate(users.observer, env.orderId), (e) => e.statusCode === 403);
  await assert.rejects(service.buildPackage(users.carrier, env.orderId), (e) => e.statusCode === 403);
  const carrierCard = await service.card(users.carrier, env.orderId);
  assert.equal(carrierCard.permissions.can_zip, false);
  assert.ok((await service.download(users.carrier, anyDoc)).data.length > 1000);
  await assert.rejects(service.card(users.otherCustomer, env.orderId), (e) => e.statusCode === 404);
  await assert.rejects(service.card(users.otherCarrier, env.orderId), (e) => e.statusCode === 404);
  await assert.rejects(service.buildPackage(users.otherCustomer, env.orderId), (e) => e.statusCode === 404);
  await assert.rejects(service.sign(users.otherCarrier, anyDoc), (e) => e.statusCode === 404);
  await assert.rejects(service.generate(users.carrier, env.orderId), (e) => e.statusCode === 403);
  await assert.rejects(service.uploadPhoto(users.customer, env.orderId, { contentType: 'image/jpeg', dataBase64: 'AA==' }), (e) => e.statusCode === 403);
  await assert.rejects(service.card(null, env.orderId), (e) => e.statusCode === 401);
  // админ — всё, и подпись за стороны невозможна
  const etrnV = await service.card(users.admin, env.orderId);
  assert.ok(etrnV.permissions.can_fallback);
  const r = await service.buildPackage(users.admin, env.orderId);
  assert.ok(r.zip.length > 10000);
});

test('карточка: статусы подписи по ролям и доступные действия', async () => {
  const env = makeEnv();
  const { service, users } = env;
  await service.generate(users.customer, env.orderId);
  const etrn = await docByKind(env, 'etrn', users.customer);
  assert.equal(etrn.actions.can_sign, true);
  assert.equal(etrn.actions.can_reject, false);
  const asCarrier = await docByKind(env, 'etrn', users.carrier);
  assert.equal(asCarrier.actions.can_sign, false);
  await service.sign(users.customer, etrn.id);
  const after = await docByKind(env, 'etrn', users.carrier);
  assert.equal(after.status_label, 'Т1: направлена перевозчику');
  assert.deepEqual(after.steps.map((s) => [s.step, s.role, s.signed]), [['T1', 'customer', true], ['T2', 'carrier', false], ['T3', 'carrier', false], ['T4', 'customer', false]]);
  assert.equal(after.actions.can_sign, true);
  assert.equal(after.actions.can_reject, true);
  assert.match(after.steps[0].certificate.serial, /^[0-9A-F]{32}$/);
  assert.equal(after.signatures[0].certificate.mock, true);
});

test('сбой оператора: подпись сохраняется как «ожидает отправки», повтор после восстановления, fallback > 4 ч', async () => {
  const env = makeEnv();
  const { service, users, operator, emitted, clock } = env;
  await service.generate(users.customer, env.orderId, { kinds: ['etrn'] });
  const etrn = await docByKind(env, 'etrn');
  await service.setMockOutage(users.admin, true);
  await assert.rejects(service.setMockOutage(users.customer, true), (e) => e.statusCode === 403);
  const r = await service.sign(users.customer, etrn.id);
  assert.equal(r.operator.status, 'pending');
  assert.equal(r.document.status, 'sent');
  assert.deepEqual(r.document.operator.pending_titles, ['T1']);
  // до порога 4 ч ручной режим не включается
  clock.advance(3 * 3600e3);
  await assert.rejects(service.fallback(users.admin, env.orderId, { reason: 'рано' }), (e) => e.statusCode === 409);
  assert.equal(emitted.filter((e) => e.type === 'fallback.triggered').length, 0);
  clock.advance(2 * 3600e3);
  const st = await service.operatorState();
  assert.equal(st.fallback_recommended, true);
  assert.ok(st.outage_hours >= 5);
  // ручной fallback админа
  await assert.rejects(service.fallback(users.customer, env.orderId, {}), (e) => e.statusCode === 403);
  const fb = await service.fallback(users.admin, env.orderId, { reason: 'Сбой ЭПД > 4 ч' });
  assert.equal(fb.documents, 1);
  const ev = emitted.find((e) => e.type === 'fallback.triggered');
  assert.equal(ev.payload.order_id, env.orderId);
  assert.equal(ev.payload.source, 'edo');
  assert.equal(ev.payload.scope, 'order');
  // в fallback подписи идут локально (без оператора)
  const s2 = await service.sign(users.carrier, etrn.id);
  assert.equal(s2.operator.status, 'local');
  // восстановление и повтор отложенного: для документа в fallback оператор не вызывается
  operator.setOutage(false);
  const retry = await service.retryPending(users.admin, env.orderId);
  assert.deepEqual(retry.results, []);
});

test('повтор отложенных титулов после восстановления оператора', async () => {
  const env = makeEnv();
  const { service, users, operator } = env;
  await service.setMockOutage(users.admin, true);
  await service.generate(users.customer, env.orderId, { kinds: ['etrn'] });
  let etrn = await docByKind(env, 'etrn');
  assert.equal(etrn.provider_doc_id, null);
  assert.equal(etrn.operator.pending_create, true);
  await service.sign(users.customer, etrn.id);
  await service.setMockOutage(users.admin, false);
  const r = await service.retryPending(users.customer, env.orderId);
  assert.equal(r.results[0].ok, true);
  etrn = await docByKind(env, 'etrn');
  assert.match(etrn.provider_doc_id, /^KL-/);
  assert.deepEqual(etrn.operator.pending_titles, []);
  assert.deepEqual((await operator.getStatus(etrn.provider_doc_id)).steps, ['T1']);
  await service.sign(users.carrier, etrn.id);
  assert.deepEqual((await operator.getStatus(etrn.provider_doc_id)).steps, ['T1', 'T2']);
});

test('фото весовой: загрузка перевозчиком, событие document.signed с doc_type weight_photo', async () => {
  const env = makeEnv();
  const r = await env.service.uploadPhoto(env.users.carrier, env.orderId, { filename: 's.jpg', contentType: 'image/jpeg', dataBase64: JPEG.toString('base64') });
  assert.equal(r.document.status, 'uploaded');
  assert.equal(r.document.sha256, sha256Hex(JPEG));
  const ev = env.emitted.find((e) => e.type === 'document.signed');
  assert.equal(ev.payload.doc_type, 'weight_photo');
  assert.equal(ev.payload.doc_hash, sha256Hex(JPEG));
  await assert.rejects(env.service.uploadPhoto(env.users.carrier, env.orderId, { contentType: 'application/pdf', dataBase64: 'AA==' }), (e) => e.statusCode === 400);
});
