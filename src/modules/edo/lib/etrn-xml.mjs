// XML ЭТрН в структуре, приближенной к формату ЭПД ФНС (транспортная накладная, титулы Т1–Т4).
// ВАЖНО: это приближение для MVP — имена элементов и атрибутов следуют логике формата
// (Файл → Документ → СвТНО…), но XSD-валидацию оператора ИС ЭПД документ не проходил.
// В боевом режиме XML титулов формирует/проверяет оператор (Контур.Логистика / СБИС) по своему API.
import { iso, ymd, initials, cargoName, BODY_LABELS } from './util.mjs';
import { formatKop } from './money.mjs';

export function xmlEscape(s) {
  return String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}

function attrs(obj) {
  return Object.entries(obj)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => ` ${k}="${xmlEscape(v)}"`)
    .join('');
}

function el(name, a = {}, children = null, indent = '') {
  if (children === null || children === undefined || (Array.isArray(children) && !children.length)) return `${indent}<${name}${attrs(a)}/>`;
  const inner = Array.isArray(children) ? children.filter(Boolean).join('\n') : String(children);
  return `${indent}<${name}${attrs(a)}>\n${inner}\n${indent}</${name}>`;
}

function party(tag, org, indent) {
  if (!org) return el(tag, {}, null, indent);
  const isIp = org.legal_form === 'IP' || String(org.inn || '').length === 12;
  const id = isIp
    ? el('ИП', { ИННФЛ: org.inn, ОГРНИП: org.ogrn, НаимИП: org.name }, null, `${indent}    `)
    : el('ЮЛ', { НаимОрг: org.name, ИННЮЛ: org.inn, КПП: org.kpp, ОГРН: org.ogrn }, null, `${indent}    `);
  return el(tag, {}, [
    el('ИдСв', {}, [id], `${indent}  `),
    el('Адрес', { АдрТекст: org.meta?.address || (org.city ? `г. ${org.city}` : ''), КодРегион: org.region_code }, null, `${indent}  `),
  ], indent);
}

/** Идентификатор файла по шаблону ЭПД: <префикс>_<получатель>_<отправитель>_<ГГГГММДД>_<GUID> */
export function etrnFileId(prefix, d, guidSeed) {
  const guid = guidSeed.replace(/[^0-9a-f]/gi, '').padEnd(32, '0').slice(0, 32);
  const g = `${guid.slice(0, 8)}-${guid.slice(8, 12)}-${guid.slice(12, 16)}-${guid.slice(16, 20)}-${guid.slice(20, 32)}`;
  const recipient = d.carrier?.inn ? `2BM-${d.carrier.inn}` : '2BM-0';
  const sender = d.customer?.inn ? `2BM-${d.customer.inn}` : '2BM-0';
  return `${prefix}_${recipient}_${sender}_${ymd(d.issued_at)}_${g}`;
}

/**
 * Т1 — титул грузоотправителя (сама накладная).
 * @param d нормализованные данные рейса (см. documents.mjs/buildDocData)
 */
export function buildEtrnXml(d, { guidSeed, version = 1, correction = null } = {}) {
  const o = d.order;
  const fileId = etrnFileId('ON_TRNACLGROT', d, guidSeed || `${o.id}${version}`);
  const number = `${o.number}-ТН${version > 1 ? `-${version}` : ''}`;
  const i2 = '  ';
  const i3 = '    ';
  const i4 = '      ';
  const body = [
    el('СвТНО', { НомТН: number, ДатаТН: iso(d.issued_at)?.slice(0, 10), ВерсияДок: version }, [
      correction ? el('Исправление', { НомИспр: version - 1, ОснИспр: correction.reason }, null, i4) : null,
      party('Грузоотправитель', d.customer, i4),
      party('Грузополучатель', d.consignee || d.customer, i4),
      party('Перевозчик', d.carrier, i4),
      el('Груз', {
        НаимГруз: cargoName(o.metal_type),
        МассаБрутто: o.cargo_weight_t,
        ЕдИзм: 'т',
        ОКЕИ: '168',
        ОпасГруз: 'нет',
      }, null, i4),
      el('ПунктПогрузки', { АдрТекст: [o.from_city, o.from_address].filter(Boolean).join(', '), КодРегион: o.from_region, ДатаВремПлан: iso(o.loading_at) }, null, i4),
      el('ПунктВыгрузки', { АдрТекст: [o.to_city, o.to_address].filter(Boolean).join(', '), КодРегион: o.to_region }, null, i4),
      el('ТС', {
        ТипТС: BODY_LABELS[d.vehicle?.body_type || o.body_type] || o.body_type,
        РегНомер: d.vehicle?.reg_number,
        ДлинаКузова: d.vehicle?.length_m ?? o.length_m,
        Грузоподъемн: d.vehicle?.capacity_t,
        Коники: (d.vehicle?.has_koniki ?? o.need_koniki) ? 'да' : 'нет',
        СТС: d.vehicle?.sts_number,
      }, null, i4),
      el('Водитель', { ФИО: d.driver?.full_name ? initials(d.driver.full_name) : undefined, ИдВодит: d.driver?.id }, null, i4),
      el('Фрахт', { Сумма: formatKop(Number(o.freight_kop)).replace(/ /g, ''), Валюта: '643', НДС: d.vat?.label }, null, i4),
      el('Основание', { НаимДок: 'Договор-заявка', НомДок: o.number, ДатаДок: iso(o.created_at)?.slice(0, 10) }, null, i4),
    ], i3),
    el('Подписант', { Титул: 'Т1', Роль: 'Грузоотправитель', ИННОрг: d.customer?.inn }, null, i3),
  ];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${el('Файл', { ИдФайл: fileId, ВерсФорм: '1.00', ВерсПрог: 'РейсКонтроль ЭДО 1.0 (приближение формата ЭПД)' }, [
    el('Документ', { Титул: 'Т1', НаимДок: 'Транспортная накладная', ДатаВремФорм: iso(d.issued_at), ИдЗаказа: o.id }, body, i2),
  ])}\n`;
  return { xml, fileId, number };
}

const TITLE_PREFIX = { T2: 'ON_TRNACLPRIN', T3: 'ON_TRNACLSDGR', T4: 'ON_TRNACLPLGR' };
const TITLE_NAME = { T2: 'Приём груза к перевозке', T3: 'Сдача груза (прибытие/выгрузка)', T4: 'Получение груза грузополучателем' };

/**
 * Т2–Т4 — ответные титулы. Ссылаются на ИдФайл Т1 и SHA-256 базового XML.
 * payload: { at, weight_t, seals, remarks }
 */
export function buildTitleXml(d, { step, baseFileId, baseSha256, payload = {}, signer = {}, guidSeed }) {
  if (!TITLE_PREFIX[step]) throw new Error(`Неизвестный титул ${step}`);
  const fileId = etrnFileId(TITLE_PREFIX[step], d, guidSeed || `${baseSha256}${step}`);
  const i3 = '    ';
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${el('Файл', { ИдФайл: fileId, ВерсФорм: '1.00', ВерсПрог: 'РейсКонтроль ЭДО 1.0 (приближение формата ЭПД)' }, [
    el('Документ', { Титул: step, НаимДок: TITLE_NAME[step], ДатаВремФорм: iso(payload.at) }, [
      el('СвИдТН', { ИдФайлТН: baseFileId, ХэшТН: baseSha256, Алг: 'SHA-256' }, null, i3),
      el('Сведения', {
        ДатаВрем: iso(payload.at),
        МассаФакт: payload.weight_t,
        Пломбы: payload.seals,
        Оговорки: payload.remarks,
      }, null, i3),
      el('Подписант', { Титул: step, Роль: signer.roleLabel, ИННОрг: signer.inn }, null, i3),
    ], '  '),
  ])}\n`;
  return { xml, fileId };
}
