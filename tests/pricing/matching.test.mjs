import test from 'node:test';
import assert from 'node:assert/strict';
import { rankCarriers, vehicleMismatch, filterCatalog } from '../../src/modules/pricing/matching.mjs';
import { metalByCode } from '../../src/modules/pricing/corridor.mjs';

const veh = (o = {}) => ({ id: 'v', body_type: 'shalanda', length_m: 13.6, capacity_t: 20, has_koniki: false, regions: ['66'], verification_status: 'verified', sts_photo_key: 'k', ...o });
const carrier = (o = {}) => ({ org_id: 'c', name: 'ООО «А»', region_code: '66', city: 'Екатеринбург', rating: 4.5, trips_done: 10, kyc_status: 'passed', vehicles: [veh()], ...o });
const req = { from_region: '66', to_region: '74', from_city_name: 'Екатеринбург', body_type: 'shalanda', length_m: 13.6, weight_t: 18, need_koniki: false };

test('Жёсткие фильтры: кузов, длина, тоннаж, коники, отклонённая машина', () => {
  assert.equal(vehicleMismatch(veh(), req), null);
  assert.match(vehicleMismatch(veh({ body_type: 'tent_top' }), req), /кузова/);
  assert.match(vehicleMismatch(veh({ length_m: 12 }), req), /короче/);
  assert.match(vehicleMismatch(veh({ capacity_t: 17.9 }), req), /грузоподъёмность/);
  assert.equal(vehicleMismatch(veh({ capacity_t: 18 }), req), null); // ровно по весу — подходит
  assert.match(vehicleMismatch(veh(), { ...req, need_koniki: true }), /коников/);
  assert.match(vehicleMismatch(veh({ verification_status: 'rejected' }), req), /проверку/);
  assert.equal(vehicleMismatch(veh({ length_m: 13.6 }), { ...req, length_m: 12 }), null); // длиннее — можно
});

test('Ранжирование: регион, рейтинг, проверки', () => {
  const list = rankCarriers(req, [
    carrier({ org_id: 'local-top', rating: 4.9 }),
    carrier({ org_id: 'local-low', rating: 3.0 }),
    carrier({ org_id: 'visitor', region_code: '72', city: 'Тюмень', rating: 4.9 }), // работает в 66 по машине
    carrier({ org_id: 'foreign', region_code: '72', vehicles: [veh({ regions: ['72'] })] }), // не работает в регионе погрузки
    carrier({ org_id: 'small', vehicles: [veh({ capacity_t: 10 })] }),
    carrier({ org_id: 'unchecked', rating: 4.9, kyc_status: 'manual_review', vehicles: [veh({ sts_photo_key: null, verification_status: 'pending' })] }),
  ]);
  const ids = list.map((x) => x.org_id);
  assert.equal(ids[0], 'local-top');
  assert.ok(!ids.includes('foreign'));
  assert.ok(!ids.includes('small'));
  assert.ok(ids.indexOf('local-low') > ids.indexOf('local-top'));
  assert.ok(ids.indexOf('unchecked') > ids.indexOf('local-top'));
  for (const x of list) assert.ok(x.score > 0 && x.score <= 100);
  assert.ok(list[0].reasons.includes('ИНН проверен'));
});

test('Ранжирование: точная длина кузова лучше избыточной, лучшая машина перевозчика', () => {
  const r12 = { ...req, length_m: 12, weight_t: 15 };
  const list = rankCarriers(r12, [
    carrier({ org_id: 'exact', vehicles: [veh({ id: 'e', length_m: 12 })] }),
    carrier({ org_id: 'long', vehicles: [veh({ id: 'l', length_m: 13.6 })] }),
    carrier({ org_id: 'both', rating: 4.5, vehicles: [veh({ id: 'b1', length_m: 13.6 }), veh({ id: 'b2', length_m: 12 })] }),
  ]);
  assert.ok(list.findIndex((x) => x.org_id === 'exact') < list.findIndex((x) => x.org_id === 'long'));
  assert.equal(list.find((x) => x.org_id === 'both').vehicle.id, 'b2');
});

test('Ранжирование: без рейтинга — нейтральная середина, пустой список', () => {
  const [x] = rankCarriers(req, [carrier({ rating: null })]);
  assert.equal(x.parts.rating, 13);
  assert.deepEqual(rankCarriers(req, []), []);
});

test('Фильтр каталога по металлу и параметрам кузова', () => {
  const cs = [
    carrier({ org_id: 'a', vehicles: [veh({ has_koniki: true })] }),
    carrier({ org_id: 'b', vehicles: [veh({ length_m: 6, capacity_t: 8 })] }),
    carrier({ org_id: 'c', region_code: '74', vehicles: [veh({ regions: ['74'], body_type: 'tent_top' })] }),
  ];
  assert.deepEqual(filterCatalog(cs, {}, metalByCode('pipe')).map((c) => c.org_id), ['a']);
  assert.deepEqual(filterCatalog(cs, { region: '74' }).map((c) => c.org_id), ['c']);
  assert.deepEqual(filterCatalog(cs, { body_type: 'shalanda', min_capacity_t: 10 }).map((c) => c.org_id), ['a']);
  assert.deepEqual(filterCatalog(cs, { length_m: 12 }).map((c) => c.org_id), ['a', 'c']);
});
