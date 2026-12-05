import test from 'node:test';
import assert from 'node:assert/strict';
import { computeFork, pickCorridor, resolveVehicleSpec, DEFAULT_CORRIDORS, tonnageCoef, validateWeight, METALS } from '../../src/modules/pricing/corridor.mjs';
import { commissionKop, recommendTariff, breakEvenKop, commissionTable, monthlyCostKop } from '../../src/modules/pricing/tariffs.mjs';
import { localRouteKm, cityById, haversineKm, CITY_TRIP_KM } from '../../src/modules/pricing/geo.mjs';
import { createRouter } from '../../src/modules/pricing/adapters/route.mjs';

const corr = { region_code: null, body_type: 'shalanda', length_m: 13.6, rate_min_kop_per_km: 8500, rate_max_kop_per_km: 11000, min_order_kop: 1_800_000 };

test('Вилка: обычный рейс Екатеринбург → Челябинск', () => {
  const route = localRouteKm(cityById('ekb'), cityById('chel'));
  assert.ok(route.distance_km > 190 && route.distance_km < 240, String(route.distance_km));
  const f = computeFork({ distance_km: route.distance_km, corridor: corr, metal: 'rebar', weight_t: 20 });
  assert.ok(f.price_min_kop < f.price_max_kop);
  assert.equal(f.price_min_kop % 10000, 0);
  assert.equal(f.price_max_kop % 10000, 0);
  assert.ok(f.recommended_kop >= f.price_min_kop && f.recommended_kop <= f.price_max_kop);
  // 20 т → коэффициент 1,05; арматура 1,0
  assert.equal(f.price_min_kop, Math.floor((route.distance_km * 8500 * 1.05) / 10000) * 10000);
});

test('Вилка: минималка на коротком плече, max не ниже min', () => {
  const f = computeFork({ distance_km: 1, corridor: corr, metal: 'sheet', weight_t: 5 });
  assert.equal(f.price_min_kop, 1_800_000);
  assert.equal(f.price_max_kop, 2_250_000); // минималка × 1,25
  assert.equal(f.breakdown.min_order_applied, true);
  const eq = computeFork({ distance_km: 10, corridor: { ...corr, rate_max_kop_per_km: 8500, min_order_kop: 0 }, metal: 'sheet', weight_t: 5 });
  assert.ok(eq.price_max_kop > eq.price_min_kop);
});

test('Вилка: граница минималки — ровно на пороге и на 1 км выше', () => {
  const c = { ...corr, min_order_kop: 850_000 }; // 100 км × 8500 = 850 000
  const at = computeFork({ distance_km: 100, corridor: c, metal: 'sheet', weight_t: 10 });
  assert.equal(at.price_min_kop, 850_000);
  assert.equal(at.breakdown.min_order_applied, false);
  const above = computeFork({ distance_km: 101, corridor: c, metal: 'sheet', weight_t: 10 });
  assert.equal(above.price_min_kop, 850_000); // 858 500 → вниз до 100 ₽
});

test('Вилка: ошибки входа', () => {
  assert.throws(() => computeFork({ distance_km: 0, corridor: corr, metal: 'sheet', weight_t: 1 }), /больше 0/);
  assert.throws(() => computeFork({ distance_km: 10, corridor: null, metal: 'sheet', weight_t: 1 }), /Нет ставки/);
  assert.throws(() => computeFork({ distance_km: 10, corridor: corr, metal: 'gold', weight_t: 1 }), /металла/);
});

test('Тоннаж: границы коэффициента 10/20 т и максимум 25 т', () => {
  assert.equal(tonnageCoef(10), 1.0);
  assert.equal(tonnageCoef(10.1), 1.05);
  assert.equal(tonnageCoef(20), 1.05);
  assert.equal(tonnageCoef(20.1), 1.1);
  assert.equal(validateWeight('25'), 25);
  assert.throws(() => validateWeight(25.1), /несколько рейсов/);
  assert.throws(() => validateWeight(0), /положительное/);
});

test('Автоподбор машины по металлу и весу', () => {
  assert.deepEqual(resolveVehicleSpec({ metal: 'sheet', weight_t: 8 }), { body_type: 'shalanda', body_explicit: false, allowed_bodies: ['shalanda', 'tent_top', 'bort', 'tent'], length_m: 6, weight_t: 8, need_koniki: false, metal: 'sheet' });
  assert.equal(resolveVehicleSpec({ metal: 'sheet', weight_t: 8, body_type: 'tent_top' }).body_explicit, true);
  assert.equal(resolveVehicleSpec({ metal: 'sheet', weight_t: 10.5 }).length_m, 12);
  assert.equal(resolveVehicleSpec({ metal: 'sheet', weight_t: 21 }).length_m, 13.6);
  assert.equal(resolveVehicleSpec({ metal: 'rebar', weight_t: 5 }).length_m, 12);
  assert.equal(resolveVehicleSpec({ metal: 'pipe', weight_t: 5 }).need_koniki, true);
  assert.throws(() => resolveVehicleSpec({ metal: 'rebar', weight_t: 5, length_m: 6 }), /от 12 м/);
  assert.throws(() => resolveVehicleSpec({ metal: 'coil', weight_t: 5, body_type: 'tent' }), /не подходит/);
});

test('Справочник ставок: региональная ставка приоритетнее общей', () => {
  const north = pickCorridor(DEFAULT_CORRIDORS, { region_code: '89', body_type: 'shalanda', length_m: 13.6 });
  assert.equal(north.region_code, '89');
  const ural = pickCorridor(DEFAULT_CORRIDORS, { region_code: '66', body_type: 'shalanda', length_m: 13.6 });
  assert.equal(ural.region_code, null);
  assert.equal(pickCorridor(DEFAULT_CORRIDORS, { region_code: '66', body_type: 'shalanda', length_m: 9 }), null);
  for (const c of DEFAULT_CORRIDORS) assert.ok(c.rate_max_kop_per_km >= c.rate_min_kop_per_km);
  for (const m of METALS) assert.ok(m.coef >= 1);
});

test('Комиссия: тарифы Старт 3% / Бизнес 1,5% / Корп 1%', () => {
  assert.equal(commissionKop(100_000_00, 'start'), 3_000_00);
  assert.equal(commissionKop(100_000_00, 'business'), 1_500_00);
  assert.equal(commissionKop(100_000_00, 'corp'), 1_000_00);
  assert.equal(commissionKop(0, 'start'), 0);
  assert.equal(commissionKop(100_000_00, 'start', { fallback: true }), 0);
});

test('Комиссия: округление половины копейки вверх, меньше — вниз', () => {
  // 50 коп × 1% = 0,5 коп → 1; 49 коп × 1% = 0,49 → 0
  assert.equal(commissionKop(50, 'corp'), 1);
  assert.equal(commissionKop(49, 'corp'), 0);
  // 1 коп × 1,5% = 0,015 → 0; 34 коп × 1,5% = 0,51 → 1; 33 коп → 0,495 → 0
  assert.equal(commissionKop(1, 'business'), 0);
  assert.equal(commissionKop(34, 'business'), 1);
  assert.equal(commissionKop(33, 'business'), 0);
  assert.throws(() => commissionKop(-1, 'start'));
  assert.throws(() => commissionKop(1.5, 'start'));
  assert.throws(() => commissionKop(100, 'vip'), /Неизвестный тариф/);
});

test('Тарифы: точки безубыточности 2,6 млн и 8 млн ₽ в месяц', () => {
  assert.equal(breakEvenKop('start', 'business'), 2_600_000_00);
  assert.equal(breakEvenKop('business', 'corp'), 8_000_000_00);
  const be = 2_600_000_00;
  assert.equal(monthlyCostKop(be, 'start'), monthlyCostKop(be, 'business'));
  assert.equal(recommendTariff(be - 100).code, 'start');
  assert.equal(recommendTariff(be).code, 'start'); // при равенстве — более простой
  assert.equal(recommendTariff(be + 100).code, 'business');
  assert.equal(recommendTariff(8_000_000_00 + 100).code, 'corp');
  assert.equal(recommendTariff(0).code, 'start');
  const t = commissionTable(50_000_00);
  assert.deepEqual(t.map((x) => x.commission_kop), [1_500_00, 750_00, 500_00]);
});

test('Маршрут: гаверсинус, коэффициент, городской рейс, сезонная дорога', () => {
  assert.ok(Math.abs(haversineKm(56.8389, 60.6057, 55.1644, 61.4368) - 192) < 5);
  assert.equal(localRouteKm(cityById('ekb'), cityById('ekb')).distance_km, CITY_TRIP_KM);
  const s = localRouteKm(cityById('tyumen'), cityById('salekhard'));
  assert.ok(s.notes.some((n) => /зимник/.test(n)));
  assert.throws(() => localRouteKm(null, cityById('ekb')), /не найден/);
  // симметрия
  assert.equal(localRouteKm(cityById('kurgan'), cityById('surgut')).distance_km, localRouteKm(cityById('surgut'), cityById('kurgan')).distance_km);
});

test('Маршрут: OSRM упал → fallback на локальный расчёт', async () => {
  const failing = async () => { throw new Error('ECONNREFUSED'); };
  const r = createRouter({ ROUTE_PROVIDER: 'osrm', OSRM_URL: 'http://127.0.0.1:1' }, { fetchImpl: failing });
  const d = await r.distance(cityById('ekb'), cityById('tyumen'));
  assert.equal(d.provider, 'local');
  assert.equal(d.fallback, true);
  const ok = createRouter({ ROUTE_PROVIDER: 'osrm', OSRM_URL: 'http://osrm' }, {
    fetchImpl: async () => ({ ok: true, json: async () => ({ code: 'Ok', routes: [{ distance: 326400 }] }) }),
  });
  assert.equal((await ok.distance(cityById('ekb'), cityById('tyumen'))).distance_km, 326.4);
  assert.equal(createRouter({ ROUTE_PROVIDER: 'yandex' }).name, 'local'); // нет ключа → локально
});
