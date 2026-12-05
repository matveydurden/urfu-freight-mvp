// Источники чужих данных (только чтение): рейс, организации (KYC), ТС, водитель, телеметрия.
// SQL-реализация читает таблицы ядра (orders, organizations, vehicles, users, telemetry_events);
// in-memory — фикстуры для тестов и dev-стенда без БД.
import { isUuid } from './repo.mjs';

export function createSqlSources(db) {
  const one = async (sql, params) => (await db.query(sql, params)).rows[0] || null;
  return {
    kind: 'sql',
    async getOrder(id) { return isUuid(id) ? one('SELECT * FROM orders WHERE id = $1', [id]) : one('SELECT * FROM orders WHERE number = $1', [String(id)]); },
    async getOrg(id) { return isUuid(id) ? one('SELECT * FROM organizations WHERE id = $1', [id]) : null; },
    async getPlatformOrg() { return one("SELECT * FROM organizations WHERE kind = 'platform' ORDER BY created_at LIMIT 1", []); },
    async getVehicle(id) { return isUuid(id) ? one('SELECT * FROM vehicles WHERE id = $1', [id]) : null; },
    async getUser(id) { return isUuid(id) ? one('SELECT id, org_id, role, full_name FROM users WHERE id = $1', [id]) : null; },
    async listTelemetry(orderId) {
      return (await db.query(
        'SELECT type, captured_at, received_at, lat, lon, accuracy_m, payload, storage_key, sha256, delayed FROM telemetry_events WHERE order_id = $1 ORDER BY captured_at, id',
        [orderId],
      )).rows;
    },
  };
}

/** Фикстуры: вымышленные организации и рейс (данные не реальные). */
export function demoFixtures() {
  const customer = {
    id: '11111111-1111-4111-8111-111111111111', kind: 'customer', legal_form: 'OOO', name: 'ООО «Металлобаза Исеть» (демо)', short_name: 'Металлобаза Исеть',
    inn: '6658000011', kpp: '665801001', ogrn: '1226600011111', okved_main: '46.72', region_code: '66', city: 'Екатеринбург', tax_regime: 'vat',
    status: 'active', kyc_status: 'passed', kyc_provider: 'mock', kyc_checked_at: '2026-11-20T08:00:00.000Z',
    kyc_result: { status: 'ACTIVE', has_debts: false, mass_address: false, vat_payer: true, director_fio: 'Сидоров Сидор Сидорович', phone: '+7 343 000-00-00' },
    bank_bik: '046577000', bank_account: '40702810000000000011', bank_name: 'Демо-банк', contact_phone: '+7 900 000-00-01', contact_email: 'buh@iset.example', meta: { address: 'г. Екатеринбург, ул. Демонстрационная, д. 1' },
  };
  const carrier = {
    id: '22222222-2222-4222-8222-222222222222', kind: 'carrier', legal_form: 'IP', name: 'ИП Кузнецов Андрей Петрович (демо)', short_name: 'ИП Кузнецов',
    inn: '667000000022', kpp: null, ogrn: '326660000000022', okved_main: '49.41', region_code: '66', city: 'Каменск-Уральский', tax_regime: 'no_vat',
    status: 'active', kyc_status: 'passed', kyc_provider: 'mock', kyc_checked_at: '2026-11-21T09:30:00.000Z',
    kyc_result: { status: 'ACTIVE', has_debts: false, tax_system: 'УСН', vat_payer: false, okved_ok: true },
    bank_bik: '046577000', bank_account: '40802810000000000022', bank_name: 'Демо-банк', contact_phone: '+7 900 000-00-02', contact_email: 'kuznetsov@example.test', meta: {},
  };
  const carrierVat = {
    ...carrier, id: '33333333-3333-4333-8333-333333333333', legal_form: 'OOO', name: 'ООО «Урал-Шаланда» (демо)', short_name: 'Урал-Шаланда', inn: '6670000033', kpp: '667001001', ogrn: '1236600000033', tax_regime: 'vat',
    kyc_result: { status: 'ACTIVE', vat_payer: true },
  };
  const platform = {
    id: '44444444-4444-4444-8444-444444444444', kind: 'platform', legal_form: 'OOO', name: 'ООО «РейсКонтроль» (демо)', inn: '6670000044', kpp: '667001001', ogrn: '1266600000044',
    city: 'Екатеринбург', region_code: '66', tax_regime: 'vat', bank_bik: '044525000', bank_account: '40702810000000007684', bank_name: 'Банк-партнёр, номинальный счёт (демо)',
  };
  const driver = { id: '55555555-5555-4555-8555-555555555555', org_id: carrier.id, role: 'carrier', full_name: 'Кузнецов Андрей Петрович' };
  const vehicle = {
    id: '66666666-6666-4666-8666-666666666666', org_id: carrier.id, driver_user_id: driver.id, body_type: 'shalanda', length_m: 13.6, capacity_t: 20, has_koniki: true,
    reg_number: 'А001АА 196', sts_number: '9900123456', sts_photo_sha256: 'a'.repeat(64), verification_status: 'verified',
  };
  const order = {
    id: '77777777-7777-4777-8777-777777777777', number: 'РК-1001', sandbox: null,
    customer_org_id: customer.id, carrier_org_id: carrier.id, driver_user_id: driver.id, vehicle_id: vehicle.id,
    from_city: 'Екатеринбург', from_region: '66', from_address: 'ул. Монтажников, 4, склад 2', from_lat: 56.8136, from_lon: 60.5401,
    to_city: 'Челябинск', to_region: '74', to_address: 'Копейское ш., 1, металлобаза', to_lat: 55.1450, to_lon: 61.4560, distance_km: 210.5,
    metal_type: 'арматура А500С, пачки 11,7 м', cargo_weight_t: 19.8, body_type: 'shalanda', length_m: 13.6, need_koniki: true,
    loading_at: '2026-12-04T04:00:00.000Z', freight_kop: 4_500_000, tariff: 'start', commission_bp: 300, commission_kop: 135_000,
    downtime_norm_minutes: 240, downtime_rate_kop_per_hour: 100_000, downtime_billable_minutes: 90, downtime_kop: 150_000, penalty_kop: 0, total_kop: 4_650_000,
    status: 'unloaded', created_at: '2026-12-03T09:12:00.000Z', assigned_at: '2026-12-03T10:00:00.000Z', loaded_at: '2026-12-04T06:10:00.000Z', unloaded_at: '2026-12-04T12:40:00.000Z',
  };
  const telemetry = [];
  const start = Date.parse('2026-12-04T04:05:00.000Z');
  telemetry.push({ type: 'geofence_enter', captured_at: new Date(start).toISOString(), received_at: new Date(start + 2000).toISOString(), lat: 56.8136, lon: 60.5401, accuracy_m: 8, payload: { zone: 'loading' } });
  for (let i = 0; i <= 12; i += 1) {
    const t = start + 2 * 3600e3 + i * 15 * 60e3;
    const k = i / 12;
    telemetry.push({
      type: 'gps', captured_at: new Date(t).toISOString(), received_at: new Date(t + (i === 6 ? 25 * 60e3 : 3000)).toISOString(),
      lat: +(56.8136 + (55.1450 - 56.8136) * k).toFixed(5), lon: +(60.5401 + (61.4560 - 60.5401) * k).toFixed(5), accuracy_m: 12, payload: { speed_kmh: 70, user_phone: '+79000000000' },
    });
  }
  telemetry.push({ type: 'photo', captured_at: '2026-12-04T05:50:00.000Z', received_at: '2026-12-04T05:50:05.000Z', lat: 56.8137, lon: 60.5402, accuracy_m: 6, payload: { kind: 'weigh' }, sha256: 'b'.repeat(64) });
  telemetry.push({ type: 'geofence_exit', captured_at: '2026-12-04T12:40:00.000Z', received_at: '2026-12-04T12:40:03.000Z', lat: 55.1450, lon: 61.4560, accuracy_m: 9, payload: { zone: 'unloading' } });
  return { customer, carrier, carrierVat, platform, driver, vehicle, order, telemetry };
}

export function createMemorySources(seed = demoFixtures()) {
  const orders = new Map();
  const orgs = new Map();
  const vehicles = new Map();
  const users = new Map();
  const telemetry = new Map();
  const api = {
    kind: 'memory',
    addOrder(o) { orders.set(o.id, { ...o }); return o; },
    addOrg(o) { orgs.set(o.id, { ...o }); return o; },
    addVehicle(v) { vehicles.set(v.id, { ...v }); return v; },
    addUser(u) { users.set(u.id, { ...u }); return u; },
    addTelemetry(orderId, rows) { telemetry.set(orderId, [...(telemetry.get(orderId) || []), ...rows]); },
    patchOrder(id, patch) { Object.assign(orders.get(id), patch); },
    async getOrder(id) { return orders.get(id) || [...orders.values()].find((o) => o.number === id) || null; },
    async getOrg(id) { return orgs.get(id) || null; },
    async getPlatformOrg() { return [...orgs.values()].find((o) => o.kind === 'platform') || null; },
    async getVehicle(id) { return vehicles.get(id) || null; },
    async getUser(id) { return users.get(id) || null; },
    async listTelemetry(orderId) { return telemetry.get(orderId) || []; },
  };
  if (seed) {
    for (const o of [seed.customer, seed.carrier, seed.carrierVat, seed.platform]) api.addOrg(o);
    api.addUser(seed.driver);
    api.addVehicle(seed.vehicle);
    api.addOrder(seed.order);
    api.addTelemetry(seed.order.id, seed.telemetry);
  }
  return api;
}
