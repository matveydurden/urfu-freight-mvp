// Контур.Фокус API v3. Боевой режим: INN_PROVIDER=kontur + KONTUR_FOCUS_KEY.
// Метод req (реквизиты и статус из ЕГРЮЛ/ЕГРИП): GET https://focus-api.kontur.ru/api3/req?key=…&inn=…
// Долги и режим НДС у Фокуса отдают отдельные платные методы (финансовый анализ / налоговые сведения),
// состав которых зависит от договора: пока не подключены — debts_kop/vat = null, KYC пометит предупреждением.
// Перед боем: сверить поля с актуальной документацией https://developer.kontur.ru/doc/focus

const BASE = 'https://focus-api.kontur.ru/api3';

function mapStatus(st) {
  if (!st) return 'unknown'; // нет сведений о статусе — на ручную проверку, а не «действует»
  if (st.dissolved) return 'liquidated';
  if (st.dissolving) return 'liquidating';
  if (st.reorganizing) return 'reorganizing';
  const s = String(st.statusString || '').toLowerCase();
  if (/банкрот/.test(s)) return 'bankrupt';
  if (/ликвидирован|прекращ/.test(s)) return 'liquidated';
  if (/ликвидац/.test(s)) return 'liquidating';
  if (/реорганизац/.test(s)) return 'reorganizing';
  return 'active';
}

/** Маппинг ответа метода req в общую форму (экспортирован для тестов). */
export function mapFocusReq(inn, json) {
  const item = Array.isArray(json) ? json[0] : null;
  if (!item) return { provider: 'kontur', inn, found: false, notes: ['Нет записи в ЕГРЮЛ/ЕГРИП'] };
  const ul = item.UL;
  const ip = item.IP;
  const addr = ul?.legalAddress?.parsedAddressRF;
  return {
    provider: 'kontur',
    inn,
    found: true,
    type: ip ? 'individual' : 'legal',
    name: ul?.legalName?.short || ul?.legalName?.full || (ip?.fio ? `ИП ${ip.fio}` : null),
    ogrn: item.ogrn || null,
    kpp: ul?.kpp || null,
    okved_main: null,
    region_code: addr?.regionCode || null,
    city: addr?.city?.topoValue || null,
    address: null,
    registered_at: ul?.registrationDate || ip?.registrationDate || null,
    status: mapStatus(ul?.status || ip?.status),
    vat: null,
    tax_system: null,
    debts_kop: null,
    penalties_kop: null,
    notes: ['Контур.Фокус: долги и НДС не запрошены (нужны методы финансового анализа по договору)'],
  };
}

export function createKonturFocusProvider({ key, fetchImpl = fetch, timeoutMs = 8000 }) {
  if (!key) throw new Error('KONTUR_FOCUS_KEY не задан');
  return {
    name: 'kontur',
    mode: 'real',
    async lookup(inn) {
      const url = `${BASE}/req?key=${encodeURIComponent(key)}&inn=${encodeURIComponent(inn)}`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`Контур.Фокус HTTP ${res.status}`);
      return mapFocusReq(inn, await res.json());
    },
  };
}
