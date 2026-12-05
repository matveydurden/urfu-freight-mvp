// DaData «Организации по ИНН» (findById/party). Боевой режим: INN_PROVIDER=dadata + DADATA_TOKEN.
// Документация: https://dadata.ru/api/find-party/ . Сведения о долгах и налоговом режиме (data.finance)
// приходят только на тарифах «Максимальный» — без них debts_kop/vat = null, KYC пометит предупреждением.

const URL_FIND = 'https://suggestions.dadata.ru/suggestions/api/4_1/rs/findById/party';

const STATUS_MAP = {
  ACTIVE: 'active',
  LIQUIDATING: 'liquidating',
  LIQUIDATED: 'liquidated',
  BANKRUPT: 'bankrupt',
  REORGANIZING: 'reorganizing',
};

/** Маппинг ответа DaData в общую форму (экспортирован для тестов). */
export function mapDadataParty(inn, json) {
  const s = json?.suggestions?.[0];
  if (!s) return { provider: 'dadata', inn, found: false, notes: ['Нет записи в ЕГРЮЛ/ЕГРИП'] };
  const d = s.data || {};
  const fin = d.finance || null;
  let vat = null;
  if (fin) {
    const ts = String(fin.tax_system || '').toUpperCase();
    vat = /USN|PSN|PATENT|ENVD/.test(ts) ? 'no_vat' : 'vat';
  }
  const rub = (x) => (x === null || x === undefined ? null : Math.round(Number(x) * 100));
  return {
    provider: 'dadata',
    inn,
    found: true,
    type: d.type === 'INDIVIDUAL' ? 'individual' : 'legal',
    name: d.name?.short_with_opf || s.value,
    ogrn: d.ogrn || null,
    kpp: d.kpp || null,
    okved_main: d.okved || null,
    region_code: d.address?.data?.region_kladr_id ? String(d.address.data.region_kladr_id).slice(0, 2) : null,
    city: d.address?.data?.city || null,
    address: d.address?.value || null,
    registered_at: d.state?.registration_date ? new Date(d.state.registration_date).toISOString().slice(0, 10) : null,
    status: STATUS_MAP[d.state?.status] || 'unknown',
    vat,
    tax_system: fin?.tax_system || null,
    debts_kop: fin ? rub(fin.debt) ?? 0 : null,
    penalties_kop: fin ? rub(fin.penalty) ?? 0 : null,
    notes: fin ? [] : ['DaData не вернула блок finance (долги, налоговый режим) — нужен расширенный тариф'],
  };
}

export function createDadataProvider({ token, fetchImpl = fetch, timeoutMs = 8000 }) {
  if (!token) throw new Error('DADATA_TOKEN не задан');
  return {
    name: 'dadata',
    mode: 'real',
    async lookup(inn) {
      const res = await fetchImpl(URL_FIND, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Token ${token}` },
        body: JSON.stringify({ query: inn, branch_type: 'MAIN' }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`DaData HTTP ${res.status}`);
      return mapDadataParty(inn, await res.json());
    },
  };
}
