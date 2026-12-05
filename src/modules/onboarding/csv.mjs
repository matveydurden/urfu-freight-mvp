// Импорт списка юрлиц/ИП (выгрузка реестра по ОКВЭД 49.41) и «тёплой базы» из CSV.
// Чистые функции: разбор CSV (RFC 4180, разделитель ; , или таб, BOM), нормализация, отбраковка.
import { validateInn, normalizeInn } from './inn.mjs';

export const MAX_IMPORT_ROWS = 5000;
export const OKVED_FREIGHT = '49.41';

export function detectDelimiter(firstLine) {
  const counts = { ';': 0, ',': 0, '\t': 0 };
  let q = false;
  for (const ch of firstLine) {
    if (ch === '"') q = !q;
    else if (!q && ch in counts) counts[ch]++;
  }
  const [best, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return n > 0 ? best : ';';
}

/** Разбор CSV в массив строк-массивов. Кавычки, "" внутри кавычек, переводы строк в кавычках. */
export function parseCsv(text, delimiter) {
  let s = String(text ?? '').replace(/^﻿/, '');
  const d = delimiter || detectDelimiter(s.split(/\r?\n/, 1)[0] || '');
  const rows = [];
  let row = [];
  let field = '';
  let q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === d) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

const HEADER_ALIASES = {
  inn: ['инн', 'inn'],
  name: ['наименование', 'название', 'организация', 'компания', 'name', 'company'],
  okved: ['оквэд', 'оквэд основной', 'okved', 'основной оквэд'],
  phone: ['телефон', 'тел', 'phone', 'мобильный'],
  email: ['email', 'e-mail', 'почта', 'эл. почта', 'электронная почта'],
  region: ['регион', 'субъект', 'region', 'код региона'],
  city: ['город', 'населенный пункт', 'населённый пункт', 'city'],
  contact: ['контакт', 'контактное лицо', 'фио', 'руководитель', 'contact'],
};

export function mapHeader(headerRow) {
  const map = {};
  headerRow.forEach((h, i) => {
    const key = String(h).trim().toLowerCase().replace(/\s+/g, ' ');
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      if (map[field] === undefined && aliases.includes(key)) map[field] = i;
    }
  });
  return map;
}

const REGION_BY_NAME = [
  [/свердлов|екатеринбург/i, '66'],
  [/челяб/i, '74'],
  [/курган/i, '45'],
  [/тюмен/i, '72'],
  [/ханты|хмао|югра/i, '86'],
  [/ямал|янао/i, '89'],
];
export const URFO_REGION_CODES = ['66', '74', '45', '72', '86', '89'];

export function normalizeRegion(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return null;
  const num = v.match(/^\d{1,3}$/);
  if (num) {
    const code = v.padStart(2, '0');
    const alias = { '96': '66', '196': '66', '174': '74', '186': '86', '89': '89' }[v];
    return alias || code;
  }
  for (const [re, code] of REGION_BY_NAME) if (re.test(v)) return code;
  return null;
}

export function normalizePhone(raw) {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (!d) return null;
  if (d.length === 11 && (d[0] === '8' || d[0] === '7')) d = '7' + d.slice(1);
  else if (d.length === 10) d = '7' + d;
  return d.length === 11 && d[0] === '7' ? '+' + d : null;
}

export function normalizeEmail(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
}

/** ОКВЭД 49.41 и его подгруппы (49.41.1, 49.41.2 …). Список кодов через запятую допускается. */
export function hasFreightOkved(raw) {
  return String(raw ?? '')
    .split(/[,;\s]+/)
    .map((x) => x.trim())
    .some((c) => c === OKVED_FREIGHT || c.startsWith(OKVED_FREIGHT + '.'));
}

export function legalFormFromName(name, innType) {
  const n = String(name || '').toUpperCase();
  if (innType === 'individual' || /^ИП\b|ИНДИВИДУАЛЬНЫЙ ПРЕДПРИНИМАТЕЛЬ/.test(n)) return 'IP';
  if (/\bПАО\b/.test(n)) return 'PAO';
  if (/\bАО\b/.test(n)) return 'AO';
  if (/\bООО\b|ОБЩЕСТВО С ОГРАНИЧЕННОЙ/.test(n)) return 'OOO';
  return 'OTHER';
}

/**
 * Разбор и отбраковка импорта.
 * source: 'registry' — выгрузка реестра, ОКВЭД 49.41 обязателен;
 *         'warm'     — тёплая база (свои контакты), ОКВЭД не обязателен, но если указан — должен быть 49.41.
 * @returns {{accepted: object[], rejected: {line:number, inn:string, reason:string}[], total:number, error?:string}}
 */
export function prepareImport(text, { source = 'registry' } = {}) {
  if (!['registry', 'warm'].includes(source)) return { accepted: [], rejected: [], total: 0, error: 'source: registry | warm' };
  const rows = parseCsv(text);
  if (rows.length < 2) return { accepted: [], rejected: [], total: 0, error: 'Файл пуст или нет строк с данными после заголовка' };
  const map = mapHeader(rows[0]);
  if (map.inn === undefined) return { accepted: [], rejected: [], total: 0, error: 'Не найдена колонка «ИНН» в заголовке' };
  if (map.name === undefined) return { accepted: [], rejected: [], total: 0, error: 'Не найдена колонка «Наименование» в заголовке' };
  const data = rows.slice(1);
  if (data.length > MAX_IMPORT_ROWS) {
    return { accepted: [], rejected: [], total: data.length, error: `Слишком много строк: ${data.length} (максимум ${MAX_IMPORT_ROWS})` };
  }
  const get = (r, f) => (map[f] === undefined ? '' : String(r[map[f]] ?? '').trim());
  const accepted = [];
  const rejected = [];
  const seen = new Set();
  data.forEach((r, i) => {
    const line = i + 2;
    const rawInn = normalizeInn(get(r, 'inn'));
    const v = validateInn(rawInn);
    if (!v.ok) return rejected.push({ line, inn: rawInn, reason: v.error });
    if (seen.has(v.inn)) return rejected.push({ line, inn: v.inn, reason: 'Дубликат ИНН в файле' });
    const name = get(r, 'name');
    if (!name) return rejected.push({ line, inn: v.inn, reason: 'Пустое наименование' });
    const okved = get(r, 'okved');
    if (source === 'registry' && !hasFreightOkved(okved)) {
      return rejected.push({ line, inn: v.inn, reason: `ОКВЭД «${okved || '—'}» не 49.41 (грузовые перевозки)` });
    }
    if (source === 'warm' && okved && !hasFreightOkved(okved)) {
      return rejected.push({ line, inn: v.inn, reason: `ОКВЭД «${okved}» не 49.41 (грузовые перевозки)` });
    }
    const phone = normalizePhone(get(r, 'phone'));
    const email = normalizeEmail(get(r, 'email'));
    seen.add(v.inn);
    accepted.push({
      line,
      inn: v.inn,
      inn_type: v.type,
      name: name.slice(0, 300),
      legal_form: legalFormFromName(name, v.type),
      okved_main: okved ? okved.split(/[,;\s]+/)[0] : null,
      region_code: normalizeRegion(get(r, 'region')) || null,
      city: get(r, 'city') || null,
      contact_name: get(r, 'contact') || null,
      contact_phone: phone,
      contact_email: email,
      warnings: [
        ...(get(r, 'phone') && !phone ? ['телефон не распознан'] : []),
        ...(get(r, 'email') && !email ? ['e-mail не распознан'] : []),
        ...(!phone && !email ? ['нет контакта для отправки приглашения'] : []),
      ],
    });
  });
  return { accepted, rejected, total: data.length };
}
