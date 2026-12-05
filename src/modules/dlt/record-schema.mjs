// Схема записи DLT «rk.dlt.v1» и валидатор «строго без ПДн» (152-ФЗ).
//
// Принцип: allowlist. В реестр попадают только перечисленные поля; каждое поле имеет жёсткий формат
// (enum, SHA-256 hex, ISO-время UTC, неотрицательное целое). Свободного текста нет вообще.
// Дополнительно (defense in depth) все строковые значения, кроме SHA-256, прогоняются через детектор
// признаков ПДн: ФИО, телефон, e-mail, ИНН физлица (и любые длинные цифровые последовательности —
// ИНН/СНИЛС/паспорт/счёт), адрес, госномер ТС. Найденное значение НИКОГДА не попадает в текст ошибки
// (чтобы ПДн не утекли в логи) — только тип признака и имя поля.
import { canonicalJson, isSha256Hex } from './canonical.mjs';

export const SCHEMA_VERSION = 'rk.dlt.v1';
export const MAX_RECORD_BYTES = 2048;
export const MAX_KOP = 1_000_000_000_000; // 10 млрд ₽ — верхняя граница любой суммы в копейках
export const MAX_MINUTES = 100_000; // ~69 суток простоя

// Коды статусов рейса (общий язык из PARALLEL_CONTRACT.md).
// Коды совпадают с автоматом статусов ядра (src/core/status.mjs).
export const ORDER_STATUSES = Object.freeze([
  'created', // Создана
  'reserved', // Резерв денег
  'assigned', // Водитель назначен
  'loading', // На погрузке
  'in_transit', // В пути
  'unloaded', // Выгружен
  'paid', // Оплачено
  'dispute', // Спор
  'cancelled', // Отменена (расширение ядра)
]);

export const STATUS_LABELS_RU = Object.freeze({
  created: 'Создана',
  reserved: 'Резерв денег',
  assigned: 'Водитель назначен',
  loading: 'На погрузке',
  in_transit: 'В пути',
  unloaded: 'Выгружен',
  paid: 'Оплачено',
  dispute: 'Спор',
  cancelled: 'Отменена',
});

export const DOC_TYPES = Object.freeze(['etrn', 'upd', 'weight_photo']);

export const REASON_CODES = Object.freeze([
  'MISSING_TERMS',
  'MISSING_DOC_HASH',
  'HASH_MISMATCH',
  'REPLICA_MISMATCH',
  'STATUS_NOT_UNLOADED',
  'DISPUTED',
  'CANCELLED',
  'DEMURRAGE_INCONSISTENT',
  'ALREADY_PAID',
  'TIMELINE_MISSING',
  'TIMELINE_INVALID',
  'AMOUNT_MISMATCH',
  'PENALTY_EXCEEDS_AMOUNT',
  'INVALID_INPUT',
]);

const SOURCE_EVENTS = Object.freeze([
  'order.created',
  'order.reserved',
  'order.status_changed',
  'document.signed',
  'demurrage.accrued',
  'telemetry.added',
  'dispute.opened',
  'payment.settled',
  'manual',
  'contract',
]);

const KOP = { type: 'int', min: 0, max: MAX_KOP };
const MIN = { type: 'int', min: 0, max: MAX_MINUTES };
const ISO = { type: 'iso' };

// Описание каждого допустимого поля.
export const FIELD_SPECS = Object.freeze({
  schema: { type: 'const', value: SCHEMA_VERSION },
  kind: { type: 'enum', values: ['terms', 'document', 'status', 'loading', 'unloading', 'demurrage', 'authorization', 'rejection'] },
  order_id: { type: 'order_id' },
  at: ISO,
  source_event: { type: 'enum', values: SOURCE_EVENTS },
  status: { type: 'enum', values: ORDER_STATUSES },
  doc_type: { type: 'enum', values: DOC_TYPES },
  doc_hash: { type: 'sha256' },
  loaded_at: ISO,
  unloaded_at: ISO,
  demurrage_minutes: MIN,
  free_minutes: MIN,
  billable_minutes: MIN,
  loading_billable_minutes: MIN,
  unloading_billable_minutes: MIN,
  freight_kop: KOP,
  demurrage_rate_kop_per_hour: KOP,
  demurrage_kop: KOP,
  penalty_kop: KOP,
  amount_kop: KOP,
  reason_codes: { type: 'enum_list', values: REASON_CODES, maxItems: REASON_CODES.length },
  contract_version: { type: 'enum', values: ['rk-contract-1'] },
});

const COMMON_REQUIRED = ['schema', 'kind', 'order_id', 'at'];
const COMMON_OPTIONAL = ['source_event'];

// Для каждого вида записи: обязательные и необязательные поля (поверх общих).
export const KIND_SPECS = Object.freeze({
  terms: { required: ['freight_kop'], optional: ['demurrage_rate_kop_per_hour', 'free_minutes', 'penalty_kop'] },
  document: { required: ['doc_type', 'doc_hash'], optional: [] },
  status: { required: ['status'], optional: [] },
  loading: { required: ['loaded_at'], optional: [] },
  unloading: { required: ['unloaded_at'], optional: [] },
  // demurrage_minutes — фактический простой (сумма по точкам), billable_minutes — сверх норматива
  // по правилам модуля 3 (норматив на точку, шаг округления); если billable нет — контракт берёт max(0, demurrage − free).
  // loading_/unloading_billable_minutes — минуты к оплате по точкам: модуль 3 округляет сумму по каждой точке отдельно,
  // контракт повторяет это правило (иначе расхождение в 1 коп. с платёжным модулем).
  demurrage: { required: ['demurrage_minutes'], optional: ['billable_minutes', 'loading_billable_minutes', 'unloading_billable_minutes'] },
  authorization: {
    required: ['amount_kop', 'freight_kop', 'demurrage_kop', 'penalty_kop', 'billable_minutes', 'contract_version'],
    optional: [],
  },
  rejection: { required: ['reason_codes', 'contract_version'], optional: [] },
});

// Имена полей, которые сами по себе указывают на ПДн (дают более понятную ошибку, чем FIELD_NOT_ALLOWED).
const PII_FIELD_NAME = /(^|_)(fio|name|first|last|middle|surname|patronymic|phone|tel|mobile|email|mail|inn|snils|passport|address|addr|street|city|plate|gos|vin|driver|person|birth|license|sts|vu)($|_)/i;

// ---------------- Детектор признаков ПДн ----------------

const RU_PLATE_LETTERS = 'АВЕКМНОРСТУХABEKMHOPCTYX';
const PII_DETECTORS = [
  { type: 'email', re: /[^\s@]+@[^\s@]+\.[^\s@]+/u },
  { type: 'phone', re: /(?:\+\s*7|(?<!\d)[78])[\s\-()]*\d{3}[\s\-()]*\d{3}[\s\-]*\d{2}[\s\-]*\d{2}(?!\d)/u },
  { type: 'snils', re: /(?<!\d)\d{3}-\d{3}-\d{3}[\s-]\d{2}(?!\d)/u },
  { type: 'passport', re: /(?<!\d)\d{2}\s\d{2}\s?\d{6}(?!\d)/u },
  {
    type: 'vehicle_plate',
    re: new RegExp(`(?<![\\p{L}\\d])[${RU_PLATE_LETTERS}]\\s?\\d{3}\\s?[${RU_PLATE_LETTERS}]{2}\\s?\\d{2,3}(?!\\d)`, 'iu'),
  },
  {
    type: 'vehicle_plate',
    re: new RegExp(`(?<![\\p{L}\\d])[${RU_PLATE_LETTERS}]{2}\\s?\\d{4}\\s?\\d{2,3}(?!\\d)`, 'iu'),
  },
  // ФИО: «Иванов И.И.», «И.И. Иванов», слово с отчественным окончанием, три слова с заглавной кириллицей.
  { type: 'fio', re: /\p{Lu}\p{Ll}+\s+\p{Lu}\.\s?\p{Lu}\./u },
  { type: 'fio', re: /\p{Lu}\.\s?\p{Lu}\.\s?\p{Lu}\p{Ll}+/u },
  { type: 'fio', re: /\p{Lu}\p{Ll}+(?:ович|евич|ьич|овна|евна|ична|инична|оглы|кызы)(?!\p{L})/u },
  { type: 'fio', re: /[А-ЯЁ][а-яё]+\s+[А-ЯЁ][а-яё]+(?:\s+[А-ЯЁ][а-яё]+)?/u },
  {
    type: 'address',
    re: /(?<!\p{L})(?:ул|улица|пр-т|просп|проспект|пер|переулок|шоссе|наб|бульвар|б-р|кв|корп|мкр|обл|область|пос|село|дер)\.?\s*[\p{L}\d]/iu,
  },
  { type: 'address', re: /(?<!\p{L})(?:г|д|дом|стр)\.\s*\p{L}*\s*\d*/iu },
  { type: 'address', re: /\b(?:street|st\.|avenue|ave\.|ulitsa|ul\.|prospekt|d\.\s*\d|kv\.\s*\d)/i },
  { type: 'cyrillic_text', re: /[А-Яа-яЁё]/u },
  { type: 'free_text', re: /\s/u },
];

// Контрольная сумма ИНН физлица (12 цифр).
export function isValidPersonInn(digits) {
  if (!/^\d{12}$/.test(digits)) return false;
  const d = digits.split('').map(Number);
  const k1 = [7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
  const k2 = [3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
  const c1 = (k1.reduce((s, k, i) => s + k * d[i], 0) % 11) % 10;
  const c2 = (k2.reduce((s, k, i) => s + k * d[i], 0) % 11) % 10;
  return c1 === d[10] && c2 === d[11];
}

/**
 * Возвращает список признаков ПДн в строке: [{ type }]. Значение совпадения не возвращается.
 */
export function detectPii(value) {
  if (typeof value !== 'string' || value.length === 0) return [];
  const found = new Set();
  for (const run of value.match(/\d+/g) || []) {
    if (run.length === 12 && isValidPersonInn(run)) found.add('inn_person');
    else if (run.length >= 9) found.add('long_digit_sequence'); // ИНН ЮЛ/ФЛ без КС, СНИЛС, телефон, паспорт, счёт
  }
  for (const d of PII_DETECTORS) {
    if (d.re.test(value)) found.add(d.type);
  }
  return [...found].map((type) => ({ type }));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function isValidOrderId(value) {
  if (typeof value !== 'string') return false;
  if (UUID_RE.test(value)) return true;
  return ORDER_ID_RE.test(value) && detectPii(value).length === 0;
}

export function normalizeIso(value) {
  if (typeof value !== 'string' || !ISO_RE.test(value)) return null;
  const t = Date.parse(value);
  if (Number.isNaN(t)) return null;
  return new Date(t).toISOString();
}

export class DltValidationError extends Error {
  constructor(errors) {
    super(`Запись DLT отклонена: ${errors.map((e) => `${e.field || '-'}:${e.code}${e.pii ? `(${e.pii})` : ''}`).join(', ')}`);
    this.name = 'DltValidationError';
    this.statusCode = 422;
    this.errors = errors;
  }
}

function checkField(field, spec, value, errors) {
  const err = (code, extra = {}) => errors.push({ field, code, ...extra });
  switch (spec.type) {
    case 'const':
      if (value !== spec.value) err('INVALID_VALUE');
      return value;
    case 'enum':
      if (!spec.values.includes(value)) err('INVALID_ENUM');
      return value;
    case 'enum_list':
      if (!Array.isArray(value) || value.length === 0 || value.length > spec.maxItems) {
        err('INVALID_LIST');
        return value;
      }
      for (const v of value) if (!spec.values.includes(v)) err('INVALID_ENUM');
      return [...new Set(value)];
    case 'sha256': {
      const v = typeof value === 'string' ? value.toLowerCase() : value;
      if (!isSha256Hex(v)) err('INVALID_SHA256');
      return v;
    }
    case 'iso': {
      const v = normalizeIso(value);
      if (!v) err('INVALID_TIMESTAMP');
      return v ?? value;
    }
    case 'int':
      if (!Number.isSafeInteger(value) || value < spec.min || value > spec.max) err('INVALID_INTEGER');
      return value;
    case 'order_id':
      if (typeof value !== 'string' || !(UUID_RE.test(value) || ORDER_ID_RE.test(value))) err('INVALID_ORDER_ID');
      return value;
    default:
      err('UNKNOWN_SPEC');
      return value;
  }
}

/**
 * Проверяет запись реестра. Возвращает { ok, errors, record } — record нормализован
 * (хэши в нижнем регистре, время в ISO UTC с миллисекундами, без undefined).
 */
export function validateRecord(input) {
  const errors = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: [{ field: null, code: 'NOT_AN_OBJECT' }], record: null };
  }
  const kindSpec = KIND_SPECS[input.kind];
  if (!kindSpec) errors.push({ field: 'kind', code: 'INVALID_ENUM' });
  const required = kindSpec ? [...COMMON_REQUIRED, ...kindSpec.required] : COMMON_REQUIRED;
  const allowed = new Set([...required, ...COMMON_OPTIONAL, ...(kindSpec ? kindSpec.optional : [])]);

  const record = {};
  for (const [field, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (!allowed.has(field)) {
      errors.push({ field, code: PII_FIELD_NAME.test(field) ? 'PII_FIELD' : 'FIELD_NOT_ALLOWED' });
      continue;
    }
    record[field] = checkField(field, FIELD_SPECS[field], value, errors);
  }
  for (const field of required) {
    if (input[field] === undefined || input[field] === null) errors.push({ field, code: 'REQUIRED' });
  }

  // Defense in depth: прогоняем все строки (кроме SHA-256) через детектор ПДн.
  for (const [field, value] of Object.entries(input)) {
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) {
      if (typeof v !== 'string') continue;
      if (FIELD_SPECS[field]?.type === 'sha256' && isSha256Hex(v.toLowerCase())) continue;
      if (field === 'order_id' && UUID_RE.test(v)) continue;
      for (const hit of detectPii(v)) errors.push({ field, code: 'PII_DETECTED', pii: hit.type });
    }
  }

  if (errors.length === 0) {
    const size = Buffer.byteLength(canonicalJson(record));
    if (size > MAX_RECORD_BYTES) errors.push({ field: null, code: 'RECORD_TOO_LARGE' });
  }
  return { ok: errors.length === 0, errors, record: errors.length === 0 ? record : null };
}

export function assertValidRecord(input) {
  const res = validateRecord(input);
  if (!res.ok) throw new DltValidationError(res.errors);
  return res.record;
}

/**
 * Обходит произвольный объект и возвращает пути со строками, похожими на ПДн: [{ path, type }].
 * Используется в тестах и как контроль на выходе (ни один блок не должен содержать ПДн).
 */
export function scanForPii(obj, path = '$', out = []) {
  if (typeof obj === 'string') {
    if (!(isSha256Hex(obj) || UUID_RE.test(obj) || normalizeIso(obj))) {
      for (const hit of detectPii(obj)) out.push({ path, type: hit.type });
    }
  } else if (Array.isArray(obj)) {
    obj.forEach((v, i) => scanForPii(v, `${path}[${i}]`, out));
  } else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (PII_FIELD_NAME.test(k)) out.push({ path: `${path}.${k}`, type: 'pii_field_name' });
      scanForPii(v, `${path}.${k}`, out);
    }
  }
  return out;
}
