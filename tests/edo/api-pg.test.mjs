// Интеграция с ядром: PostgreSQL (БД reisk_test_edo), миграция 040, HTTP-маршруты /api/edo/*, автоформирование
// по order.status_changed, подпись Т1–Т4 по ролям, ZIP 115-ФЗ (распаковка и сверка), права.
// Требует PostgreSQL ядра (127.0.0.1:5544); если БД недоступна — тест пропускается.
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { IDS } from '../../src/core/demo.mjs';
import { readZip } from '../../src/modules/edo/lib/zip.mjs';
import { sha256Hex } from '../../src/modules/edo/lib/util.mjs';

const BASE = process.env.TEST_DATABASE_BASE || 'postgres://reisk_app@127.0.0.1:5544';
async function dbAvailable() {
  const c = new pg.Client({ connectionString: `${BASE}/postgres`, connectionTimeoutMillis: 1500 });
  try { await c.connect(); await c.end(); return true; } catch { return false; }
}
const skip = !(await dbAvailable()) && 'PostgreSQL ядра недоступен';

test('ЭДО через HTTP ядра: автоформирование, Т1–Т4, УПД, ZIP 115-ФЗ, права', { skip }, async (t) => {
  const { startTestApp } = await import('../helpers/app.mjs');
  const app = await startTestApp({ name: 'edo', modules: ['edo'] });
  t.after(() => app.close());
  const { api, ctx } = app;
  const cust = (await app.login('customer')).token;
  const carr = (await app.login(IDS.userCarrierIp)).token;
  const adm = (await app.login('admin')).token;
  const obs = (await app.login('observer')).token;
  const other = (await app.login(IDS.userCarrierOoo)).token;

  const created = await api('POST', '/api/orders', {
    fromCity: 'Екатеринбург', toCity: 'Челябинск', fromAddress: 'ул. Монтажников, 4', toAddress: 'Копейское ш., 1', distanceKm: 210,
    metalType: 'Арматура А500С', weightT: 19.5, bodyType: 'shalanda', lengthM: 13.6, needKoniki: true, freightRub: 45000, // только ядро + edo: вилки нет
    driverUserId: IDS.userCarrierIp, vehicleId: IDS.vehicleIp,
  }, cust);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const orderId = created.body.order.id;

  // до назначения — документов нет; заказчик видит заглушки
  let card = await api('GET', `/api/edo/orders/${orderId}`, null, cust);
  assert.equal(card.status, 200);
  assert.ok(card.body.documents.every((d) => d.missing));

  for (const to of ['reserved', 'assigned']) await ctx.orders.transition(orderId, to, { role: 'system' });
  await ctx.edo.idle();
  card = await api('GET', `/api/edo/orders/${orderId}`, null, carr);
  const kinds = card.body.documents.filter((d) => !d.missing).map((d) => d.kind).sort();
  assert.deepEqual(kinds, ['contract', 'etrn']);
  const etrn = card.body.documents.find((d) => d.kind === 'etrn');
  assert.match(etrn.storage_key, new RegExp(`^order/${orderId}/etrn-v1\\.xml$`));

  // титулы по ролям через HTTP
  assert.equal((await api('POST', `/api/edo/documents/${etrn.id}/sign`, { step: 'T1' }, carr)).status, 403);
  assert.equal((await api('POST', `/api/edo/documents/${etrn.id}/sign`, { step: 'T1' }, other)).status, 404);
  assert.equal((await api('POST', `/api/edo/documents/${etrn.id}/sign`, { step: 'T1' }, cust)).status, 200);
  for (const to of ['loading', 'in_transit']) await ctx.orders.transition(orderId, to, { role: 'system' });
  const t2 = await api('POST', `/api/edo/documents/${etrn.id}/sign`, { step: 'T2', payload: { weight_t: 19.5, seals: 'ПЛ-1' } }, carr);
  assert.equal(t2.status, 200, JSON.stringify(t2.body));
  assert.equal(t2.body.document.status, 'accepted');
  await ctx.orders.transition(orderId, 'unloaded', { role: 'system' });
  await ctx.edo.idle();
  assert.equal((await api('POST', `/api/edo/documents/${etrn.id}/sign`, { step: 'T3' }, carr)).status, 200);
  const t4 = await api('POST', `/api/edo/documents/${etrn.id}/sign`, { step: 'T4' }, cust);
  assert.equal(t4.body.document.status, 'signed');

  card = await api('GET', `/api/edo/orders/${orderId}`, null, cust);
  const upd = card.body.documents.find((d) => d.kind === 'upd');
  assert.ok(upd && !upd.missing, 'УПД сформирован автоматически после выгрузки');
  assert.equal(upd.totals.vat, 0, 'ИП без НДС по KYC');
  assert.equal((await api('POST', `/api/edo/documents/${upd.id}/sign`, {}, carr)).status, 200);
  assert.equal((await api('POST', `/api/edo/documents/${upd.id}/sign`, {}, cust)).body.document.status, 'signed');

  // подписи и хэши в БД
  const sigs = await app.db.many('SELECT step, role, signed_hash FROM edo_signatures WHERE order_id = $1 ORDER BY signed_at', [orderId]);
  assert.deepEqual(sigs.map((s) => s.step), ['T1', 'T2', 'T3', 'T4', 'seller', 'buyer']);
  const docRow = await app.db.one("SELECT sha256, status FROM order_documents WHERE order_id = $1 AND kind = 'etrn'", [orderId]);
  assert.equal(docRow.status, 'signed');

  // скачивание файла
  const file = await api('GET', `/api/edo/documents/${etrn.id}/file?file=pdf`, null, carr);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'application/pdf');
  assert.equal(sha256Hex(file.body), file.headers.get('x-content-sha256'));

  // ZIP 115-ФЗ
  assert.equal((await api('GET', `/api/edo/orders/${orderId}/package.zip`, null, carr)).status, 403);
  assert.equal((await api('GET', `/api/edo/orders/${orderId}/package.zip`, null, obs)).status, 403);
  const zipRes = await api('GET', `/api/edo/orders/${orderId}/package.zip`, null, cust);
  assert.equal(zipRes.status, 200);
  assert.equal(zipRes.headers.get('content-type'), 'application/zip');
  assert.equal(zipRes.headers.get('x-integrity'), 'ok');
  const files = new Map(readZip(zipRes.body).map((e) => [e.name, e.data]));
  const manifest = JSON.parse(files.get('manifest.json').toString());
  for (const f of manifest.files) assert.equal(sha256Hex(files.get(f.path)), f.sha256, f.path);
  assert.equal(manifest.documents.find((d) => d.kind === 'etrn').sha256, docRow.sha256);
  assert.ok(files.has('kyc/kyc-extract.json'));
  const verified = await api('POST', '/api/edo/verify-zip', zipRes.body, cust, { 'Content-Type': 'application/zip' });
  assert.equal(verified.body.ok, true, JSON.stringify(verified.body));

  // наблюдатель — только хэши
  const oc = await api('GET', `/api/edo/orders/${orderId}`, null, obs);
  assert.equal(oc.status, 200);
  assert.equal(oc.body.hashes_only, true);
  assert.ok(!JSON.stringify(oc.body).includes('Челябинск'));
  assert.equal((await api('GET', `/api/edo/documents/${etrn.id}/file`, null, obs)).status, 403);

  // целостность и админ
  const v = await api('GET', `/api/edo/orders/${orderId}/verify`, null, adm);
  assert.equal(v.body.ok, true);
  assert.equal(v.body.checked_signatures, 6);
  const op = await api('GET', '/api/edo/operator', null, adm);
  assert.equal(op.body.mode, 'mock');
});

test('ЭДО вместе со всеми модулями: фото весовой из PWA водителя, хэши в DLT после полной подписи, ZIP', { skip }, async (t) => {
  const { startTestApp } = await import('../helpers/app.mjs');
  const app = await startTestApp({ name: 'edo_all' });
  t.after(() => app.close());
  const { api, ctx } = app;
  const cust = (await app.login('customer')).token;
  const carr = (await app.login(IDS.userCarrierIp)).token;
  const created = await api('POST', '/api/orders', {
    fromCity: 'Екатеринбург', toCity: 'Челябинск', distanceKm: 210, metalType: 'sheet', weightT: 18, bodyType: 'shalanda', lengthM: 13.6,
    driverUserId: IDS.userCarrierIp, vehicleId: IDS.vehicleIp, // ставка — рекомендованная из вилки (вилку с клиента не принимаем)
  }, cust);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const orderId = created.body.order.id;
  for (const to of ['reserved', 'assigned', 'loading']) await ctx.orders.transition(orderId, to, { role: 'system' });
  const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64');
  const ph = await api('POST', `/api/driver/orders/${orderId}/photos`, { client_event_id: '9a1b2c3d-0000-4000-8000-000000000001', kind: 'weigh', data_base64: JPEG.toString('base64'), captured_at: ctx.clock.now().toISOString() }, carr);
  assert.ok([200, 201].includes(ph.status), JSON.stringify(ph.body));
  for (const to of ['in_transit', 'unloaded']) await ctx.orders.transition(orderId, to, { role: 'system' });
  await ctx.edo.idle();

  const card = await api('GET', `/api/edo/orders/${orderId}`, null, cust);
  assert.equal(card.status, 200, JSON.stringify(card.body));
  const photo = card.body.documents.find((d) => d.kind === 'weigh_photo');
  assert.ok(photo, 'фото весовой от модуля driver видно в карточке');
  const etrn = card.body.documents.find((d) => d.kind === 'etrn');
  for (const [tok, step] of [[cust, 'T1'], [carr, 'T2'], [carr, 'T3']]) assert.equal((await api('POST', `/api/edo/documents/${etrn.id}/sign`, { step }, tok)).status, 200);
  const ledgerBefore = JSON.stringify(await ctx.ledger.listByOrder(orderId));
  assert.ok(!ledgerBefore.includes(etrn.sha256), 'до Т4 хэш ЭТрН в реестр не пишется');
  assert.equal((await api('POST', `/api/edo/documents/${etrn.id}/sign`, { step: 'T4' }, cust)).status, 200);
  await new Promise((r) => setTimeout(r, 200));
  const ledgerAfter = JSON.stringify(await ctx.ledger.listByOrder(orderId));
  assert.ok(ledgerAfter.includes(etrn.sha256), 'после Т4 хэш ЭТрН записан в DLT');

  const zipRes = await api('GET', `/api/edo/orders/${orderId}/package.zip`, null, cust);
  assert.equal(zipRes.status, 200, zipRes.body?.error);
  const files = new Map(readZip(zipRes.body).map((e) => [e.name, e.data]));
  const manifest = JSON.parse(files.get('manifest.json').toString());
  assert.ok(manifest.files.some((f) => f.kind === 'weigh_photo' && f.sha256 === photo.sha256));
  for (const f of manifest.files) assert.equal(sha256Hex(files.get(f.path)), f.sha256, f.path);
  const kyc = files.get('kyc/kyc-extract.json').toString();
  assert.ok(!/\+7\d{10}|@/.test(kyc), 'в выписке KYC нет телефонов и e-mail');
});
