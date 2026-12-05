// Демо-рейсы для PWA водителя (DEMO_MODE): заказчик «УралМеталлТорг» → водитель ИП Сафонов.
// Создаются через сервис заказов ядра (с его хуками и событиями) один раз — по метке meta.seed = 'driver'.
// Резерв денег ставится системным переходом с пометкой meta.demo_reserve (без реального холда в банке).
import { IDS } from '../../core/demo.mjs';

export const DEMO_ORDERS = [
  {
    key: 'tagil-ekb',
    from_city: 'Нижний Тагил', from_region: '66', from_address: 'Металлобаза «Восточная», ул. Индустриальная, 1 (вымышл.)', from_lat: 57.9194, from_lon: 59.9650,
    to_city: 'Екатеринбург', to_region: '66', to_address: 'Склад металлопроката, ул. Монтажников, 4 (вымышл.)', to_lat: 56.8100, to_lon: 60.5400,
    distance_km: 142, metal_type: 'rebar', cargo_weight_t: 19.5, body_type: 'shalanda', length_m: 13.6, need_koniki: true, freight_rub: 32000,
  },
  {
    key: 'ekb-chel',
    from_city: 'Екатеринбург', from_region: '66', from_address: 'Металлобаза «Уктус», ул. Сибирский тракт, 12 (вымышл.)', from_lat: 56.7900, from_lon: 60.6800,
    to_city: 'Челябинск', to_region: '74', to_address: 'Стройплощадка, Копейское ш., 40 (вымышл.)', to_lat: 55.1400, to_lon: 61.4800,
    distance_km: 205, metal_type: 'sheet', cargo_weight_t: 18, body_type: 'shalanda', length_m: 13.6, need_koniki: false, freight_rub: 41000,
  },
];

export async function seedDriverDemo(ctx) {
  const { db, orders, log, clock } = ctx;
  if (!orders?.create) return [];
  const existing = await db.many(`SELECT meta->>'seed_key' AS k FROM orders WHERE meta->>'seed' = 'driver'`);
  const have = new Set(existing.map((r) => r.k));
  const customer = await db.one('SELECT * FROM users WHERE id = $1', [IDS.userCustomer]);
  const driver = await db.one('SELECT * FROM users WHERE id = $1', [IDS.userCarrierIp]);
  if (!customer || !driver) return [];
  const created = [];
  for (const d of DEMO_ORDERS) {
    if (have.has(d.key)) continue;
    try {
      const { key, freight_rub: rub, ...rest } = d;
      const o = await orders.create({
        ...rest,
        freight_kop: rub * 100,
        tariff: 'start',
        carrier_org_id: driver.org_id,
        driver_user_id: driver.id,
        vehicle_id: IDS.vehicleIp,
        loading_at: new Date(clock.nowMs() + 2 * 3600e3).toISOString(),
        allow_out_of_corridor: true,
        meta: { seed: 'driver', seed_key: key, demo_reserve: true },
      }, { id: customer.id, org_id: customer.org_id, role: 'customer' });
      await orders.transition(o.id, 'reserved', { role: 'system' }, { reason: 'Демо: резерв денег (seed driver, без банка)' });
      created.push(o.id);
    } catch (e) {
      log?.warn?.(`driver seed skipped ${d.key}: ${e.message}`);
    }
  }
  return created;
}
