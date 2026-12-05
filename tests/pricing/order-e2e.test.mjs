// E2E критерия приёмки №1: менеджер создаёт заявку с вилкой цены и выбирает водителя за ≤ 5 минут.
// Ядро + onboarding (каталог 152-ФЗ) + pricing, своя БД reisk_test_pricing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app.mjs';
import { IDS } from '../../src/core/demo.mjs';

let t;
let cust;
let admin;
test.before(async () => {
  t = await startTestApp({ name: 'pricing', modules: ['onboarding', 'pricing'] });
  cust = (await t.login('customer')).token;
  admin = (await t.login('admin')).token;
});
test.after(async () => { await t?.close(); });

test('Сценарий «заявка и выбор водителя за ≤ 5 минут» (мастер в 3 шага через API)', async () => {
  const started = Date.now();
  const draftStartedAt = new Date().toISOString();
  // шаг 0: справочники
  const dict = await t.api('GET', '/api/pricing/dictionaries');
  assert.equal(dict.status, 200);
  assert.equal(dict.body.regions.length, 6);
  assert.ok(dict.body.regions.find((r) => r.code === '66').cities.some((c) => c.id === 'ekb'));
  // шаг 1: маршрут и груз → вилка
  const input = { from_city: 'ekb', to_city: 'chel', metal: 'pipe', weight_t: 18 };
  const q = await t.api('POST', '/api/pricing/quote', input);
  assert.equal(q.status, 200, JSON.stringify(q.body));
  assert.equal(q.body.spec.length_m, 12);
  assert.equal(q.body.spec.need_koniki, true);
  assert.ok(q.body.price_min_kop > 0 && q.body.price_min_kop < q.body.price_max_kop);
  assert.equal(q.body.route.provider, 'local');
  assert.deepEqual(q.body.tariffs.recommended.map((x) => x.code), ['start', 'business', 'corp']);
  // шаг 2: подбор водителя (только каталог, жёсткие фильтры: коники, длина ≥ 12, тоннаж ≥ 18)
  const m = await t.api('POST', '/api/pricing/match', input, cust);
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.ok(m.body.candidates.length >= 2);
  for (const c of m.body.candidates) {
    assert.equal(c.vehicle.has_koniki, true);
    assert.ok(c.vehicle.length_m >= 12 && c.vehicle.capacity_t >= 18);
  }
  const scores = m.body.candidates.map((c) => c.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
  const best = m.body.candidates[0];
  // шаг 3: заявка с выбранным водителем и ставкой из вилки (ядро POST /api/orders + хук pricing)
  const freightKop = q.body.recommended_kop;
  const o = await t.api('POST', '/api/orders', {
    fromCity: 'ekb', toCity: 'chel', metalType: 'pipe', weightT: 18, freight_kop: freightKop, tariff: 'business',
    driverUserId: best.vehicle.driver_user_id, vehicleId: best.vehicle.id, draftStartedAt, loadingAt: new Date(Date.now() + 86400e3).toISOString(),
  }, cust);
  assert.equal(o.status, 201, JSON.stringify(o.body));
  const order = o.body.order;
  assert.equal(order.status, 'created');
  assert.equal(order.from_city, 'Екатеринбург');
  assert.equal(order.from_region, '66');
  assert.equal(order.to_city, 'Челябинск');
  assert.equal(order.price_min_kop, q.body.price_min_kop);
  assert.equal(order.price_max_kop, q.body.price_max_kop);
  assert.equal(order.freight_kop, freightKop);
  assert.equal(order.commission_kop, Math.round(freightKop * 150 / 10000));
  assert.equal(order.carrier_org_id, best.org_id);
  assert.equal(order.driver_user_id, best.vehicle.driver_user_id);
  assert.equal(order.length_m, 12);
  assert.equal(order.need_koniki, true);
  assert.equal(order.meta.match.score, best.score);
  assert.ok(Date.now() - started < 5 * 60e3);
  const ev = t.ctx.events.history().filter((e) => e.type === 'order.created').pop();
  assert.equal(ev.orderId, order.id);

  // метрика времени до заявки
  const metric = await t.api('GET', '/api/pricing/metrics/time-to-order', null, admin);
  assert.equal(metric.status, 200);
  assert.ok(metric.body.orders >= 1);
  assert.equal(metric.body.share_within_5min, 100);
});

test('Ставка вне вилки отклоняется, без цены — подставляется рекомендованная', async () => {
  const q = (await t.api('POST', '/api/pricing/quote', { from_city: 'ekb', to_city: 'tyumen', metal: 'sheet', weight_t: 8 })).body;
  const out = await t.api('POST', '/api/orders', { fromCity: 'ekb', toCity: 'tyumen', metalType: 'sheet', weightT: 8, freight_kop: q.price_max_kop + 10000 }, cust);
  assert.equal(out.status, 422);
  const auto = await t.api('POST', '/api/orders', { fromCity: 'Екатеринбург', toCity: 'Тюмень', metalType: 'sheet', weightT: 8 }, cust);
  assert.equal(auto.status, 201, JSON.stringify(auto.body));
  assert.equal(auto.body.order.freight_kop, q.recommended_kop);
  assert.equal(auto.body.order.length_m, 6);
});

test('152-ФЗ: водитель без действующего согласия не подбирается и не назначается', async () => {
  const input = { from_city: 'ntagil', to_city: 'ekb', metal: 'sheet', weight_t: 15, body_type: 'shalanda' };
  const before = await t.api('POST', '/api/pricing/match', input, cust);
  const ip = before.body.candidates.find((c) => c.org_id === IDS.orgCarrierIp);
  assert.ok(ip, 'демо-ИП ядра в каталоге');
  const carrier = (await t.login(IDS.userCarrierIp)).token;
  assert.equal((await t.api('POST', '/api/onboarding/me/consent/revoke', { reason: 'тест' }, carrier)).status, 200);
  const after = await t.api('POST', '/api/pricing/match', input, cust);
  assert.ok(!after.body.candidates.some((c) => c.org_id === IDS.orgCarrierIp));
  const cat = await t.api('GET', '/api/pricing/catalog', null, cust);
  assert.ok(!cat.body.carriers.some((c) => c.org_id === IDS.orgCarrierIp));
  const o = await t.api('POST', '/api/orders', { fromCity: 'ntagil', toCity: 'ekb', metalType: 'sheet', weightT: 15, bodyType: 'shalanda', driverUserId: IDS.userCarrierIp }, cust);
  assert.equal(o.status, 422);
  assert.match(o.body.error, /согласия 152-ФЗ/);
  // вернул согласие — снова доступен
  const { CURRENT_CONSENT_VERSION } = await import('../../src/modules/onboarding/consent.mjs');
  await t.api('POST', '/api/onboarding/me/consent', { accepted: true, version: CURRENT_CONSENT_VERSION }, carrier);
  const back = await t.api('POST', '/api/pricing/match', input, cust);
  assert.ok(back.body.candidates.some((c) => c.org_id === IDS.orgCarrierIp));
});

test('Водитель с неподходящей машиной не назначается; смена водителя до резерва', async () => {
  // ООО ядра: тент-верх 12 м без коников — трубы (нужны коники) не возит
  const bad = await t.api('POST', '/api/orders', { fromCity: 'chel', toCity: 'ekb', metalType: 'pipe', weightT: 10, driverUserId: IDS.userCarrierOoo }, cust);
  assert.equal(bad.status, 422);
  assert.match(bad.body.error, /коников|кузова/);
  const o = (await t.api('POST', '/api/orders', { fromCity: 'chel', toCity: 'ekb', metalType: 'sheet', weightT: 10, driverUserId: IDS.userCarrierOoo }, cust)).body.order;
  assert.equal(o.body_type, 'tent_top'); // кузов не задан — зафиксирован по выбранной машине
  assert.equal(o.carrier_org_id, IDS.orgCarrierOoo);
  const cands = await t.api('GET', `/api/pricing/orders/${o.id}/candidates`, null, cust);
  assert.equal(cands.status, 200);
  const other = cands.body.candidates.find((c) => c.org_id !== IDS.orgCarrierOoo);
  assert.ok(other);
  const sel = await t.api('POST', `/api/pricing/orders/${o.id}/select`, { driver_user_id: other.vehicle.driver_user_id }, cust);
  assert.equal(sel.status, 200, JSON.stringify(sel.body));
  assert.equal(sel.body.order.carrier_org_id, other.org_id);
  assert.ok(t.ctx.events.history().some((e) => e.type === 'order.carrier_selected' && e.orderId === o.id));
  // перевозчик не может выбирать; админ не может менять за заказчика
  const carrier = (await t.login('carrier')).token;
  assert.equal((await t.api('POST', `/api/pricing/orders/${o.id}/select`, { driver_user_id: IDS.userCarrierOoo }, carrier)).status, 403);
});

test('Каталог: фильтры и роли; справочник ставок правит только админ', async () => {
  assert.equal((await t.api('GET', '/api/pricing/catalog')).status, 401);
  const carrier = (await t.login('carrier')).token;
  assert.equal((await t.api('GET', '/api/pricing/catalog', null, carrier)).status, 403);
  const all = (await t.api('GET', '/api/pricing/catalog', null, cust)).body.carriers;
  const north = (await t.api('GET', '/api/pricing/catalog?region=86', null, cust)).body.carriers;
  assert.ok(north.length >= 1 && north.length < all.length);
  const koniki = (await t.api('GET', '/api/pricing/catalog?koniki=1&metal=pipe', null, cust)).body.carriers;
  assert.ok(koniki.every((c) => c.vehicles.every((v) => v.has_koniki && v.length_m >= 12)));
  // ожидающие модерации не видны
  assert.ok(!all.some((c) => /Голованов|СибирьГрузАвто/.test(c.name)));

  const list = (await t.api('GET', '/api/pricing/corridors', null, cust)).body.corridors;
  const c = list.find((x) => x.body_type === 'shalanda' && Number(x.length_m) === 12 && !x.region_code);
  assert.equal((await t.api('PUT', `/api/pricing/corridors/${c.id}`, { rate_min_rub_per_km: 80 }, cust)).status, 403);
  assert.equal((await t.api('PUT', `/api/pricing/corridors/${c.id}`, { rate_min_rub_per_km: 200, rate_max_rub_per_km: 100 }, admin)).status, 400);
  const before = (await t.api('POST', '/api/pricing/quote', { from_city: 'ekb', to_city: 'kurgan', metal: 'rebar', weight_t: 15, body_type: 'shalanda' })).body;
  const upd = await t.api('PUT', `/api/pricing/corridors/${c.id}`, { rate_min_rub_per_km: 90, rate_max_rub_per_km: 120 }, admin);
  assert.equal(upd.status, 200);
  assert.equal(upd.body.corridor.rate_min_kop_per_km, 9000);
  const after = (await t.api('POST', '/api/pricing/quote', { from_city: 'ekb', to_city: 'kurgan', metal: 'rebar', weight_t: 15, body_type: 'shalanda' })).body;
  assert.ok(after.price_min_kop > before.price_min_kop);
});

test('Хук терпим к заявкам других модулей: металл названием, город вне справочника, вес > 25 т', async () => {
  // как в тестах edo: металл строкой, ставка — рекомендованная из вилки
  const edo = await t.api('POST', '/api/orders', {
    fromCity: 'Екатеринбург', toCity: 'Челябинск', distanceKm: 210, metalType: 'Арматура А500С', weightT: 19.5, bodyType: 'shalanda', lengthM: 13.6, needKoniki: true,
    driverUserId: IDS.userCarrierIp, vehicleId: IDS.vehicleIp, // ставка — рекомендованная из вилки (вилку с клиента не принимаем)
  }, cust);
  assert.equal(edo.status, 201, JSON.stringify(edo.body));
  assert.equal(edo.body.order.distance_km, 210, 'пробег клиента сохраняется');
  assert.ok(edo.body.order.meta.pricing, 'вилка посчитана по металлу из названия');
  // город вне УрФО и неизвестный металл — без вилки, но каталог-гейт работает
  const kazan = await t.api('POST', '/api/orders', { fromCity: 'Казань', toCity: 'Екатеринбург', metalType: 'Медь', weightT: 10, freightRub: 60000, driverUserId: IDS.userCarrierIp }, cust);
  assert.equal(kazan.status, 201, JSON.stringify(kazan.body));
  assert.match(kazan.body.order.meta.pricing_skipped, /не из справочника/);
  const heavy = await t.api('POST', '/api/orders', { fromCity: 'ekb', toCity: 'chel', metalType: 'sheet', weightT: 30, freightRub: 60000 }, cust);
  assert.equal(heavy.status, 201, JSON.stringify(heavy.body));
  assert.match(heavy.body.order.meta.pricing_skipped, /несколько рейсов/);
  // гейт 152-ФЗ не ослаблен: перевозчик на модерации (без каталога) не назначается и вне справочника
  const pendingUser = (await t.db.one(`SELECT u.id FROM users u JOIN onb_profiles p ON p.org_id = u.org_id WHERE p.moderation_status = 'pending' AND u.role = 'carrier' LIMIT 1`)).id;
  const bad = await t.api('POST', '/api/orders', { fromCity: 'Казань', toCity: 'Екатеринбург', freightRub: 60000, driverUserId: pendingUser }, cust);
  assert.equal(bad.status, 422);
});
