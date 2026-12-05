import test from 'node:test';
import assert from 'node:assert/strict';
import { checkTransition, allowedNext, TRANSITIONS, STATUSES } from '../../src/core/status.mjs';
import { commissionKop, TARIFFS } from '../../src/core/tariffs.mjs';
import { makeInn, accountKeyValid, demoSeedData, IDS } from '../../src/core/demo.mjs';
import { redact, redactString } from '../../src/core/log.mjs';
import { startTestApp } from '../helpers/app.mjs';

test('автомат статусов: прямой путь ТЗ допустим', () => {
  const path = ['created', 'reserved', 'assigned', 'loading', 'in_transit', 'unloaded', 'paid'];
  for (let i = 0; i < path.length - 1; i++) assert.equal(checkTransition(path[i], path[i + 1]).ok, true, `${path[i]}->${path[i + 1]}`);
});

test('автомат статусов: перескоки и выход из финальных запрещены (409)', () => {
  for (const [from, to] of [['created', 'assigned'], ['created', 'paid'], ['reserved', 'loading'], ['loading', 'unloaded'], ['paid', 'dispute'], ['cancelled', 'created'], ['in_transit', 'paid']]) {
    const r = checkTransition(from, to);
    assert.equal(r.ok, false, `${from}->${to}`);
    assert.equal(r.code, 409);
  }
  assert.deepEqual(allowedNext('paid'), []);
  for (const s of STATUSES) assert.ok(TRANSITIONS[s], s);
});

test('автомат статусов: роль проверяется (403)', () => {
  assert.equal(checkTransition('reserved', 'assigned', 'customer').code, 403);
  assert.equal(checkTransition('loading', 'in_transit', 'customer').code, 403);
  assert.equal(checkTransition('dispute', 'paid', 'customer').code, 403);
  assert.equal(checkTransition('dispute', 'paid', 'admin').ok, true);
  assert.equal(checkTransition('unloaded', 'paid', 'observer').code, 403);
  assert.equal(checkTransition('unloaded', 'dispute', 'customer').ok, true);
});

test('тарифы: комиссии Старт 3%, Бизнес 1,5%, Корп 1%', () => {
  assert.equal(commissionKop(100000_00, TARIFFS.start.commissionBp), 3000_00);
  assert.equal(commissionKop(100000_00, TARIFFS.business.commissionBp), 1500_00);
  assert.equal(commissionKop(100000_00, TARIFFS.corp.commissionBp), 1000_00);
  assert.equal(commissionKop(33333, 150), 500); // 499.995 -> 500
  assert.equal(TARIFFS.business.monthlyFeeKop, 39000_00);
});

test('демо-данные: ИНН и счета с верными контрольными суммами', () => {
  assert.equal(makeInn('770708389'), '7707083893'); // известный пример контрольной суммы
  const d = demoSeedData();
  for (const o of d.orgs) {
    assert.match(o.inn, /^00\d{8}(\d{2})?$/, 'вымышленный код региона 00');
    if (o.bank_account) assert.ok(accountKeyValid(o.bank_bik, o.bank_account), o.name);
  }
});

test('логи без ПДн', () => {
  const s = redactString('Звонок +7 (900) 000-10-01, ИНН 0066003007, почта a.b@example.ru, госномер Т000МК196');
  assert.doesNotMatch(s, /900|example|Т000МК/);
  assert.deepEqual(redact({ phone: '+79000000001', full_name: 'Иван', orderId: 'x' }), { phone: '[redacted]', full_name: '[redacted]', orderId: 'x' });
});

test('ядро через HTTP: вход, RBAC, создание заявки и переходы', async (t) => {
  const app = await startTestApp({ name: 'core', modules: [] });
  t.after(() => app.close());
  const health = await app.api('GET', '/api/health');
  assert.equal(health.status, 200);

  assert.equal((await app.api('GET', '/api/orders')).status, 401);
  const cust = await app.login('customer');
  const car = await app.login(IDS.userCarrierIp);
  const car2 = await app.login(IDS.userCarrierOoo);
  const adm = await app.login('admin');
  const obs = await app.login('observer');

  const body = { fromCity: 'Екатеринбург', toCity: 'Челябинск', freightRub: 45000, tariff: 'start', driverUserId: IDS.userCarrierIp, carrierOrgId: IDS.orgCarrierIp, vehicleId: IDS.vehicleIp, bodyType: 'shalanda', lengthM: 13.6 };
  assert.equal((await app.api('POST', '/api/orders', body, car.token)).status, 403, 'перевозчик не создаёт заявки');
  assert.equal((await app.api('POST', '/api/orders', body, obs.token)).status, 403);
  const created = await app.api('POST', '/api/orders', body, cust.token);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const o = created.body.order;
  assert.equal(o.status, 'created');
  assert.equal(o.commission_kop, 1350_00);
  assert.match(o.number, /^РК-\d{4}-\d{6}$/);

  // доступ к объекту
  assert.equal((await app.api('GET', `/api/orders/${o.id}`, null, car.token)).status, 200);
  assert.equal((await app.api('GET', `/api/orders/${o.id}`, null, car2.token)).status, 404, 'чужой перевозчик не видит рейс');
  assert.equal((await app.api('GET', `/api/orders/${o.id}`, null, obs.token)).status, 403, 'наблюдатель — только реестр');
  assert.equal((await app.api('GET', `/api/orders/${o.id}`, null, adm.token)).status, 200);
  const carView = (await app.api('GET', `/api/orders/${o.id}`, null, car.token)).body.order;
  assert.equal(carView.commission_kop, undefined, 'перевозчику комиссия заказчика не показывается');

  // переходы
  assert.equal((await app.api('POST', `/api/orders/${o.id}/transition`, { to: 'assigned' }, car.token)).status, 409, 'нельзя без резерва');
  const sys = { role: 'system' };
  await app.ctx.orders.transition(o.id, 'reserved', sys, { reason: 'тест: резерв' });
  assert.equal((await app.api('POST', `/api/orders/${o.id}/transition`, { to: 'assigned' }, cust.token)).status, 403, 'заказчик не принимает рейс за водителя');
  const r = await app.api('POST', `/api/orders/${o.id}/transition`, { to: 'assigned' }, car.token);
  assert.equal(r.status, 200);
  assert.equal(r.body.order.status, 'assigned');
  const det = await app.api('GET', `/api/orders/${o.id}`, null, cust.token);
  assert.deepEqual(det.body.history.map((h) => h.to_status), ['created', 'reserved', 'assigned']);

  // события
  const seen = [];
  app.ctx.events.on('order.status_changed', (p) => seen.push(`${p.from}->${p.to}`));
  await app.ctx.orders.transition(o.id, 'loading', sys);
  assert.deepEqual(seen, ['assigned->loading']);
});
