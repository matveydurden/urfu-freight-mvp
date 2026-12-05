// Демо-данные ядра (все организации и люди вымышлены). ИНН — с верной контрольной суммой,
// но с несуществующим кодом региона «00», чтобы не совпасть с реальными компаниями.
// Р/с — с верным контрольным ключом для вымышленного БИК 040000999.
import { TARIFFS } from './tariffs.mjs';

export const DEMO_BIK = '040000999';
export const IDS = {
  orgPlatform: '00000000-0000-4000-8000-000000000001',
  orgObserver: '00000000-0000-4000-8000-000000000002',
  orgCustomer: '00000000-0000-4000-8000-000000000010',
  orgCarrierIp: '00000000-0000-4000-8000-000000000020',
  orgCarrierOoo: '00000000-0000-4000-8000-000000000021',
  userAdmin: '00000000-0000-4000-8000-0000000000a1',
  userObserver: '00000000-0000-4000-8000-0000000000b1',
  userCustomer: '00000000-0000-4000-8000-0000000000c1',
  userCarrierIp: '00000000-0000-4000-8000-0000000000d1',
  userCarrierOoo: '00000000-0000-4000-8000-0000000000d2',
  vehicleIp: '00000000-0000-4000-8000-0000000000e1',
  vehicleOoo: '00000000-0000-4000-8000-0000000000e2',
};

const W10 = [2, 4, 10, 3, 5, 9, 4, 6, 8];
const W12a = [7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
const W12b = [3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
const ctrl = (digits, w) => (w.reduce((s, k, i) => s + k * digits[i], 0) % 11) % 10;

/** Достроить ИНН контрольными цифрами: base — 9 цифр (юрлицо) или 10 цифр (ИП/физлицо). */
export function makeInn(base) {
  const d = String(base).split('').map(Number);
  if (d.length === 9) return base + ctrl(d, W10);
  if (d.length === 10) {
    const c1 = ctrl(d, W12a);
    const c2 = ctrl([...d, c1], W12b);
    return `${base}${c1}${c2}`;
  }
  throw new Error('base: 9 или 10 цифр');
}

const ACC_W = [7, 1, 3];
/** Проверка контрольного ключа расчётного счёта по БИК (для кредитных организаций). */
export function accountKeyValid(bik, account) {
  const s = String(bik).slice(-3) + String(account);
  if (!/^\d{23}$/.test(s)) return false;
  return s.split('').reduce((acc, ch, i) => acc + ((Number(ch) * ACC_W[i % 3]) % 10), 0) % 10 === 0;
}
/** Подобрать контрольную цифру (9-я позиция счёта). */
export function makeAccount(bik, prefix5, rest11) {
  for (let k = 0; k <= 9; k++) {
    const acc = `${prefix5}810${k}${rest11}`;
    if (accountKeyValid(bik, acc)) return acc;
  }
  throw new Error('не удалось подобрать ключ');
}

export function demoSeedData() {
  return {
    orgs: [
      { id: IDS.orgPlatform, kind: 'platform', legal_form: 'OOO', name: 'ООО «РейсКонтроль» (демо)', short_name: 'РейсКонтроль', inn: makeInn('006600100'), kpp: '006601001', region_code: '66', city: 'Екатеринбург', tax_regime: 'vat', kyc_status: 'passed', bank_bik: DEMO_BIK, bank_account: makeAccount(DEMO_BIK, '40702', '00000000001'), bank_name: 'Банк-партнёр (демо)' },
      { id: IDS.orgObserver, kind: 'observer', legal_form: 'BANK', name: 'АО «Банк-наблюдатель» (демо)', short_name: 'Банк-наблюдатель', inn: makeInn('007700200'), region_code: '66', city: 'Екатеринбург', kyc_status: 'passed' },
      { id: IDS.orgCustomer, kind: 'customer', legal_form: 'OOO', name: 'ООО «УралМеталлТорг» (вымышл.)', short_name: 'УралМеталлТорг', inn: makeInn('006600300'), kpp: '006601001', okved_main: '46.72', region_code: '66', city: 'Екатеринбург', tax_regime: 'vat', kyc_status: 'passed', tariff: 'start', bank_bik: DEMO_BIK, bank_account: makeAccount(DEMO_BIK, '40702', '00000000003'), bank_name: 'Банк-партнёр (демо)' },
      { id: IDS.orgCarrierIp, kind: 'carrier', legal_form: 'IP', name: 'ИП Сафонов И. П. (вымышл.)', short_name: 'ИП Сафонов', inn: makeInn('0066004001'), ogrn: '300000000000001', okved_main: '49.41', region_code: '66', city: 'Нижний Тагил', tax_regime: 'no_vat', kyc_status: 'passed', catalog_visible: true, bank_bik: DEMO_BIK, bank_account: makeAccount(DEMO_BIK, '40802', '00000000004'), bank_name: 'Банк-партнёр (демо)' },
      { id: IDS.orgCarrierOoo, kind: 'carrier', legal_form: 'OOO', name: 'ООО «ТагилТрансЛогистик» (вымышл.)', short_name: 'ТагилТрансЛогистик', inn: makeInn('007400500'), kpp: '007401001', okved_main: '49.41', region_code: '74', city: 'Челябинск', tax_regime: 'vat', kyc_status: 'passed', catalog_visible: true, bank_bik: DEMO_BIK, bank_account: makeAccount(DEMO_BIK, '40702', '00000000005'), bank_name: 'Банк-партнёр (демо)' },
    ],
    users: [
      { id: IDS.userAdmin, org_id: IDS.orgPlatform, role: 'admin', full_name: 'Мария Котова (арбитр, вымышл.)', phone: '+79000000001' },
      { id: IDS.userObserver, org_id: IDS.orgObserver, role: 'observer', full_name: 'Павел Ершов (банк, вымышл.)', phone: '+79000000002' },
      { id: IDS.userCustomer, org_id: IDS.orgCustomer, role: 'customer', full_name: 'Ольга Демидова (логист, вымышл.)', phone: '+79000001001' },
      { id: IDS.userCarrierIp, org_id: IDS.orgCarrierIp, role: 'carrier', full_name: 'Илья Сафонов (водитель, вымышл.)', phone: '+79000002001' },
      { id: IDS.userCarrierOoo, org_id: IDS.orgCarrierOoo, role: 'carrier', full_name: 'Руслан Хакимов (водитель, вымышл.)', phone: '+79000002002' },
    ],
    vehicles: [
      { id: IDS.vehicleIp, org_id: IDS.orgCarrierIp, driver_user_id: IDS.userCarrierIp, body_type: 'shalanda', length_m: 13.6, capacity_t: 20, has_koniki: true, reg_number: 'Т000МК196', sts_number: '0000000001', regions: ['66', '74', '72', '45'], verification_status: 'verified' },
      { id: IDS.vehicleOoo, org_id: IDS.orgCarrierOoo, driver_user_id: IDS.userCarrierOoo, body_type: 'tent_top', length_m: 12, capacity_t: 20, has_koniki: false, reg_number: 'Е000ХА174', sts_number: '0000000002', regions: ['74', '66', '45'], verification_status: 'verified' },
    ],
    // Базовые вилки ₽/км (ориентир рынка УрФО, допущение для MVP; модуль pricing может переопределить своим справочником)
    corridors: [
      ['shalanda', 13.6, 90_00, 120_00, 15000_00, 1200_00],
      ['shalanda', 12, 85_00, 110_00, 14000_00, 1100_00],
      ['tent_top', 13.6, 85_00, 115_00, 14000_00, 1100_00],
      ['tent_top', 12, 80_00, 105_00, 13000_00, 1000_00],
      ['tent', 13.6, 75_00, 100_00, 12000_00, 1000_00],
      ['tent', 6, 55_00, 75_00, 7000_00, 800_00],
      ['bort', 6, 50_00, 70_00, 6500_00, 700_00],
      ['bort', 12, 70_00, 95_00, 11000_00, 900_00],
    ],
  };
}

export async function seedDemo(db) {
  const d = demoSeedData();
  for (const o of d.orgs) {
    const cols = Object.keys(o);
    await db.query(`INSERT INTO organizations(${cols.join(',')}, source, status) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}, 'seed', 'active') ON CONFLICT (id) DO NOTHING`, cols.map((c) => o[c]));
  }
  for (const u of d.users) {
    await db.query(`INSERT INTO users(id, org_id, role, full_name, phone, is_demo, consent_at, consent_version) VALUES ($1,$2,$3,$4,$5,true, now(), 'demo') ON CONFLICT (id) DO NOTHING`, [u.id, u.org_id, u.role, u.full_name, u.phone]);
  }
  for (const v of d.vehicles) {
    const cols = Object.keys(v);
    await db.query(`INSERT INTO vehicles(${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) ON CONFLICT (id) DO NOTHING`, cols.map((c) => v[c]));
  }
  for (const [body, len, min, max, minOrder, dt] of d.corridors) {
    await db.query(`INSERT INTO price_corridors(region_code, body_type, length_m, rate_min_kop_per_km, rate_max_kop_per_km, min_order_kop, downtime_rate_kop_per_hour)
      SELECT NULL,$1,$2,$3,$4,$5,$6 WHERE NOT EXISTS (SELECT 1 FROM price_corridors WHERE region_code IS NULL AND body_type=$1 AND length_m=$2 AND active)`, [body, len, min, max, minOrder, dt]);
  }
  return { tariffs: Object.keys(TARIFFS) };
}
