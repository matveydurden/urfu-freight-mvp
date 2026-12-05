// Мок проверки по ИНН: детерминированные реалистичные ответы без сети (форма как у DaData/Фокуса после маппинга).
// Все организации вымышлены. Особые ИНН (см. MOCK_FIXTURES) дают «плохие» сценарии для демо и тестов.
import crypto from 'node:crypto';
import { completeInn, validateInn } from '../inn.mjs';

const fx = (prefix, data) => [completeInn(prefix), data];

export const MOCK_FIXTURES = Object.fromEntries([
  fx('667100001', { name: 'ООО «УралСтальТранс»', status: 'active', vat: 'vat', debts_kop: 0, okved_main: '49.41', region_code: '66', city: 'Екатеринбург' }),
  fx('667100002', { name: 'ООО «Тагил-Логистик»', status: 'active', vat: 'no_vat', tax_system: 'USN', debts_kop: 1_250_000, okved_main: '49.41', region_code: '66', city: 'Нижний Тагил' }),
  fx('745100003', { name: 'ООО «ЧелябМеталлПеревозка»', status: 'active', vat: 'vat', debts_kop: 0, okved_main: '49.41', region_code: '74', city: 'Челябинск' }),
  fx('667100004', { name: 'ООО «Старый Обоз»', status: 'liquidated', vat: 'vat', debts_kop: 0, okved_main: '49.41', region_code: '66', city: 'Екатеринбург' }),
  fx('720300005', { name: 'ООО «СибирьГрузАвто»', status: 'active', vat: 'vat', debts_kop: 34_780_000, okved_main: '49.41', region_code: '72', city: 'Тюмень' }),
  fx('450100006', { name: 'ООО «Зауралье-Транзит»', status: 'liquidating', vat: 'no_vat', tax_system: 'USN', debts_kop: 0, okved_main: '49.41', region_code: '45', city: 'Курган' }),
  fx('667100007', { name: 'ООО «МеталлБаза Исеть»', status: 'active', vat: 'vat', debts_kop: 0, okved_main: '46.72', region_code: '66', city: 'Екатеринбург' }),
  fx('861000008', { name: 'ООО «ЮграТрак»', status: 'bankrupt', vat: 'vat', debts_kop: 512_000_000, okved_main: '49.41', region_code: '86', city: 'Сургут' }),
]);

/** ИНН, который мок считает «не найденным в ЕГРЮЛ» (валиден по контрольной сумме). */
export const MOCK_NOT_FOUND_INN = completeInn('663999999');

const SURNAMES = ['Кузнецов', 'Шилов', 'Пермяков', 'Хабибуллин', 'Ведерников', 'Сафронов', 'Мухаметов', 'Голованов'];
const NAMES = ['А. В.', 'С. Н.', 'Р. Р.', 'Д. И.', 'М. Ю.', 'Е. П.'];
const CITY_BY_REGION = { 66: 'Екатеринбург', 74: 'Челябинск', 45: 'Курган', 72: 'Тюмень', 86: 'Сургут', 89: 'Новый Уренгой' };

function seeded(inn) {
  const h = crypto.createHash('sha256').update(inn).digest();
  return (i) => h[i % h.length];
}

export function mockLookup(innRaw) {
  const v = validateInn(innRaw);
  if (!v.ok) return { provider: 'mock', inn: v.inn, found: false, notes: [v.error] };
  const inn = v.inn;
  if (inn === MOCK_NOT_FOUND_INN) return { provider: 'mock', inn, found: false, notes: ['Нет записи в ЕГРЮЛ/ЕГРИП'] };
  const r = seeded(inn);
  // демо-ИНН ядра: «00» + код региона (0066…, 0074…)
  const region = inn.startsWith('00') ? inn.slice(2, 4) : inn.slice(0, 2);
  const f = MOCK_FIXTURES[inn];
  const individual = v.type === 'individual';
  const base = {
    provider: 'mock',
    inn,
    found: true,
    type: v.type,
    name: individual
      ? `ИП ${SURNAMES[r(1) % SURNAMES.length]} ${NAMES[r(2) % NAMES.length]}`
      : `ООО «Транс-${['Урал', 'Исеть', 'Металл', 'Север', 'Магистраль', 'Вектор'][r(3) % 6]} ${inn.slice(-3)}»`,
    ogrn: (individual ? '3' : '1') + region + String(10_000_000_000 + (r(4) * 65536 + r(5) * 256 + r(6))).slice(-(individual ? 12 : 10)),
    kpp: individual ? null : `${region}${String(r(7) % 99).padStart(2, '0')}01001`,
    okved_main: r(8) % 10 < 8 ? '49.41' : '52.29',
    region_code: region,
    city: CITY_BY_REGION[region] || null,
    address: `${CITY_BY_REGION[region] || 'г. Екатеринбург'}, ул. Промышленная, д. ${1 + (r(9) % 120)}`,
    registered_at: `20${String(10 + (r(10) % 15)).padStart(2, '0')}-0${1 + (r(11) % 9)}-1${r(12) % 10}`,
    status: 'active',
    vat: individual ? (r(13) % 3 === 0 ? 'vat' : 'no_vat') : r(13) % 4 === 0 ? 'no_vat' : 'vat',
    tax_system: null,
    debts_kop: r(14) % 7 === 0 ? (r(15) * 37 + 500) * 100 : 0,
    penalties_kop: 0,
    notes: ['Мок-ответ: данные вымышлены'],
  };
  if (base.vat === 'no_vat') base.tax_system = 'USN';
  return f ? { ...base, ...f } : base;
}

export function createMockInnProvider() {
  return {
    name: 'mock',
    mode: 'mock',
    async lookup(inn) {
      return mockLookup(inn);
    },
  };
}
