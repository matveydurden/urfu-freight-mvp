// Общие мелочи модуля ЭДО: хэши, канонический JSON, даты, подписи полей.
import crypto from 'node:crypto';

export const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
export const isSha256 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

/** Канонический JSON: ключи по возрастанию, без пробелов (для подписываемых сообщений и manifest). */
export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const TZ = 'Asia/Yekaterinburg';
const dtf = new Intl.DateTimeFormat('ru-RU', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const df = new Intl.DateTimeFormat('ru-RU', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' });

export function toDate(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
export const iso = (v) => toDate(v)?.toISOString() ?? null;
/** «05.12.2026 13:00» по Екатеринбургу (УрФО) */
export const fmtDateTime = (v) => (toDate(v) ? dtf.format(toDate(v)).replace(',', '') : '—');
export const fmtDate = (v) => (toDate(v) ? df.format(toDate(v)) : '—');
/** YYYYMMDD по Екатеринбургу — для имён файлов ЭПД */
export function ymd(v) {
  const p = df.formatToParts(toDate(v) || new Date(0));
  const g = (t) => p.find((x) => x.type === t)?.value;
  return `${g('year')}${g('month')}${g('day')}`;
}

export const BODY_LABELS = {
  shalanda: 'Шаланда (открытая платформа)',
  tent_top: 'Тент с верхней загрузкой',
  tent: 'Тент',
  bort: 'Бортовой',
};
// коды типов металла из модуля pricing (orders.metal_type) → наименование груза
export const METAL_LABELS = {
  rebar: 'Арматура (прутки 11,7 м)', sheet: 'Лист г/к, х/к', coil: 'Рулонная сталь', pipe: 'Трубы',
  beam: 'Балка, швеллер', profile: 'Уголок, профильная труба', wire: 'Катанка, проволока',
};
export const cargoName = (code) => (code ? `Металлопрокат: ${METAL_LABELS[code] || code}` : 'Металлопрокат');

export const LEGAL_FORMS = { OOO: 'ООО', IP: 'ИП', AO: 'АО', PAO: 'ПАО', BANK: 'Банк', OTHER: '' };

export function orgLine(org) {
  if (!org) return '—';
  const req = [`ИНН ${org.inn || '—'}`];
  if (org.kpp) req.push(`КПП ${org.kpp}`);
  if (org.ogrn) req.push(`${org.legal_form === 'IP' ? 'ОГРНИП' : 'ОГРН'} ${org.ogrn}`);
  return `${org.name || '—'}, ${req.join(', ')}`;
}

export function orgAddress(org) {
  return org?.meta?.address || org?.address || [org?.city ? `г. ${org.city}` : null, org?.region_code ? `регион ${org.region_code}` : null].filter(Boolean).join(', ') || '—';
}

/** «Иванов Иван Иванович» -> «Иванов И. И.» */
export function initials(fullName) {
  if (!fullName) return '';
  const [last, ...rest] = String(fullName).trim().split(/\s+/);
  return [last, ...rest.map((r) => `${r[0].toUpperCase()}.`)].join(' ');
}

export function asBuffer(x) {
  if (Buffer.isBuffer(x)) return x;
  if (x instanceof Uint8Array) return Buffer.from(x.buffer, x.byteOffset, x.byteLength);
  return Buffer.from(String(x), 'utf8');
}
