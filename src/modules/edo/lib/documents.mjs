// Генерация документов рейса: договор-заявка, ЭТрН (XML + PDF-визуализация), УПД, счёт, отчёт агента.
// Чистые функции: данные рейса + issued_at → байты. Без часов и случайности, поэтому хэш воспроизводим.
import { PdfLayout } from './pdf.mjs';
import { buildEtrnXml } from './etrn-xml.mjs';
import { resolveVat, buildUpdLines, computeUpd, vatOnAmount } from './vat.mjs';
import { formatKop, formatRub, kopToWords } from './money.mjs';
import { fmtDate, fmtDateTime, orgLine, orgAddress, initials, sha256Hex, cargoName, BODY_LABELS } from './util.mjs';
import { KINDS } from './workflow.mjs';

export const DEFAULT_PLATFORM = {
  id: null,
  kind: 'platform',
  legal_form: 'OOO',
  name: 'ООО «РейсКонтроль» (демо)',
  inn: '6670000000',
  kpp: '667001001',
  ogrn: '1266600000000',
  city: 'Екатеринбург',
  region_code: '66',
  tax_regime: 'vat',
  bank_name: 'Банк-партнёр (номинальный счёт, ст. 860.1 ГК РФ)',
  bank_bik: '046500000',
  bank_account: '40702810000000007684',
};

const n = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));

/**
 * Нормализованные данные для всех шаблонов.
 * @param src { order, customer, carrier, platform, vehicle, driver, consignee }
 */
export function buildDocData(src, { issuedAt, version = 1, correction = null, vatBaseRate = 22, pricesIncludeVat = true, platformVatRate = null } = {}) {
  const order = { ...src.order };
  for (const k of ['freight_kop', 'downtime_kop', 'penalty_kop', 'commission_kop', 'commission_bp', 'downtime_billable_minutes', 'downtime_norm_minutes', 'downtime_rate_kop_per_hour']) order[k] = n(order[k]);
  if (!order.total_kop) order.total_kop = order.freight_kop + order.downtime_kop - order.penalty_kop;
  order.total_kop = n(order.total_kop);
  const commission = order.commission_kop || Math.round((order.freight_kop * order.commission_bp) / 10000);
  const vat = resolveVat(src.carrier, { baseRate: vatBaseRate });
  const upd = computeUpd(buildUpdLines(order), vat, { included: pricesIncludeVat });
  const platform = src.platform || DEFAULT_PLATFORM;
  const pVat = resolveVat(platform, { baseRate: platformVatRate ?? vatBaseRate });
  const commissionVat = vatOnAmount(commission, pVat.mode === 'vat' ? pVat.rate : null, { included: true });
  return {
    order,
    customer: src.customer || null,
    carrier: src.carrier || null,
    consignee: src.consignee || null,
    platform,
    vehicle: src.vehicle || null,
    driver: src.driver || null,
    issued_at: issuedAt || order.unloaded_at || order.assigned_at || order.created_at,
    version,
    correction,
    vat,
    upd,
    commission: { amount: commission, vat: commissionVat.vat, label: pVat.label },
  };
}

function footer(d, kind) {
  return `РейсКонтроль · ${KINDS[kind].title} · рейс № ${d.order.number} · версия ${d.version} · сформировано ${fmtDateTime(d.issued_at)} (ЕКБ)`;
}

function correctionLine(d) {
  return d.correction ? `Исправление № ${d.version - 1}: ${d.correction.reason || 'уточнение данных'}` : null;
}

function signatureBlock(L, items) {
  L.signatures(items.map((it) => ({ ...it, status: 'Подпись УКЭП — в карточке документов рейса' })));
}

export function renderContract(d) {
  const o = d.order;
  const L = new PdfLayout({ title: `Договор-заявка № ${o.number}`, subject: 'Договор-заявка на перевозку груза', creationDate: d.issued_at, keywords: o.id }, { footer: footer(d, 'contract') });
  L.title(`Договор-заявка на перевозку груза № ${o.number}`, `от ${fmtDate(d.issued_at)} · версия ${d.version}${d.correction ? ` · ${correctionLine(d)}` : ''}`);
  L.section('Стороны');
  L.kv([
    ['Заказчик (грузоотправитель)', orgLine(d.customer)],
    ['Адрес заказчика', orgAddress(d.customer)],
    ['Перевозчик', orgLine(d.carrier)],
    ['Адрес перевозчика', orgAddress(d.carrier)],
    ['Оператор платформы (агент)', orgLine(d.platform)],
  ]);
  L.section('Маршрут и сроки');
  L.kv([
    ['Пункт погрузки', [o.from_city, o.from_address].filter(Boolean).join(', ')],
    ['Пункт выгрузки', [o.to_city, o.to_address].filter(Boolean).join(', ')],
    ['Расстояние', o.distance_km ? `${o.distance_km} км` : null],
    ['Дата и время подачи', o.loading_at ? `${fmtDateTime(o.loading_at)} (ЕКБ)` : 'по согласованию'],
  ]);
  L.section('Груз и транспорт');
  L.kv([
    ['Груз', cargoName(o.metal_type)],
    ['Масса', o.cargo_weight_t ? `${o.cargo_weight_t} т` : null],
    ['Тип кузова', BODY_LABELS[o.body_type] || o.body_type],
    ['Длина кузова', o.length_m ? `${o.length_m} м` : null],
    ['Коники', o.need_koniki ? 'требуются' : 'не требуются'],
    ['Транспортное средство', d.vehicle ? `${BODY_LABELS[d.vehicle.body_type] || ''} ${d.vehicle.length_m || ''} м, ${d.vehicle.capacity_t || ''} т, госномер ${d.vehicle.reg_number || '—'}` : 'назначается перевозчиком'],
    ['Водитель', d.driver?.full_name ? initials(d.driver.full_name) : 'назначается перевозчиком'],
  ]);
  L.section('Стоимость и оплата');
  L.kv([
    ['Ставка фрахта', `${formatRub(o.freight_kop)} (${d.vat.mode === 'vat' ? `в т. ч. НДС ${d.vat.label}` : 'без НДС'})`],
    ['Сумма прописью', kopToWords(o.freight_kop)],
    ['Норматив простоя', `${Math.round(o.downtime_norm_minutes / 60 * 10) / 10} ч на погрузке и выгрузке; сверх норматива — ${formatRub(o.downtime_rate_kop_per_hour)} за час`],
    ['Порядок оплаты', 'Резерв 100 % фрахта на номинальном счёте до выезда; выплата перевозчику на расчётный счёт после подтверждения выгрузки. Автоакцепт через 24–48 ч при отсутствии спора. Выплаты на карты физлиц не производятся.'],
    ['Тариф заказчика', `${({ start: '«Старт»', business: '«Бизнес»', corp: '«Корп»' })[o.tariff] || o.tariff}, вознаграждение платформы ${(o.commission_bp / 100).toFixed(2).replace('.', ',')} %`],
  ]);
  L.section('Документооборот');
  L.text('Стороны обмениваются ЭТрН и УПД в электронном виде через аккредитованного оператора ИС ЭПД с подписанием усиленной квалифицированной электронной подписью (УКЭП). SHA-256 хэши документов фиксируются в распределённом реестре платформы без персональных данных.', { size: 9 });
  signatureBlock(L, [
    { label: 'Заказчик', name: d.customer?.name },
    { label: 'Перевозчик', name: d.carrier?.name },
  ]);
  return L.toBuffer();
}

export function renderEtrn(d, { fileId, xmlSha256, number }) {
  const o = d.order;
  const L = new PdfLayout({ title: `ЭТрН № ${number}`, subject: 'Электронная транспортная накладная — визуализация', creationDate: d.issued_at, keywords: fileId }, { footer: footer(d, 'etrn') });
  L.title(`Транспортная накладная № ${number}`, `Визуализация ЭТрН · от ${fmtDate(d.issued_at)} · юридически значим XML-файл с УКЭП`);
  L.kv([['ИдФайл (Т1)', fileId], ['SHA-256 XML', xmlSha256], correctionLine(d) ? ['Исправление', correctionLine(d)] : ['', '']], { size: 8 });
  L.section('1. Грузоотправитель');
  L.kv([['Наименование', orgLine(d.customer)], ['Адрес', orgAddress(d.customer)]]);
  L.section('2. Грузополучатель');
  L.kv([['Наименование', orgLine(d.consignee || d.customer)], ['Адрес выгрузки', [o.to_city, o.to_address].filter(Boolean).join(', ')]]);
  L.section('3. Груз');
  L.kv([['Наименование', cargoName(o.metal_type)], ['Масса брутто', o.cargo_weight_t ? `${o.cargo_weight_t} т` : '—'], ['Опасный груз', 'нет']]);
  L.section('4. Сопроводительные документы');
  L.kv([['Договор-заявка', `№ ${o.number} от ${fmtDate(o.created_at)}`], ['УПД', 'формируется после выгрузки']]);
  L.section('5. Перевозчик и транспортное средство');
  L.kv([
    ['Перевозчик', orgLine(d.carrier)],
    ['Транспортное средство', d.vehicle ? `${BODY_LABELS[d.vehicle.body_type] || ''}, ${d.vehicle.length_m || ''} м, ${d.vehicle.capacity_t || ''} т` : '—'],
    ['Госномер', d.vehicle?.reg_number || '—'],
    ['Водитель', d.driver?.full_name ? initials(d.driver.full_name) : '—'],
  ]);
  L.section('6. Приём и сдача груза');
  L.kv([
    ['Пункт погрузки', [o.from_city, o.from_address].filter(Boolean).join(', ')],
    ['Подача (план)', o.loading_at ? `${fmtDateTime(o.loading_at)} (ЕКБ)` : '—'],
    ['Пункт выгрузки', [o.to_city, o.to_address].filter(Boolean).join(', ')],
  ]);
  L.section('7. Стоимость перевозки');
  L.kv([['Фрахт', `${formatRub(o.freight_kop)} (${d.vat.mode === 'vat' ? `в т. ч. НДС ${d.vat.label}` : 'без НДС'})`]]);
  L.section('Титулы ЭТрН');
  L.table([{ title: 'Титул', width: 12 }, { title: 'Содержание', width: 50 }, { title: 'Подписывает', width: 38 }], [
    ['Т1', 'Сведения грузоотправителя, передача накладной перевозчику', 'Грузоотправитель (заказчик)'],
    ['Т2', 'Приём груза к перевозке: время, масса, пломбы', 'Перевозчик (водитель)'],
    ['Т3', 'Прибытие и сдача груза (выгрузка)', 'Перевозчик (водитель)'],
    ['Т4', 'Получение груза, подтверждение / оговорки', 'Грузополучатель (заказчик)'],
  ]);
  L.space(6);
  L.text('Статусы подписания титулов, сертификаты и квитанции оператора ИС ЭПД — в карточке документов рейса.', { size: 8, color: '#5b6776' });
  return L.toBuffer();
}

export function renderUpd(d) {
  const o = d.order;
  const { rows, totals, vat } = d.upd;
  const num = `${o.number}${d.version > 1 ? `/${d.version}` : ''}`;
  const L = new PdfLayout({ title: `УПД № ${num}`, subject: 'Универсальный передаточный документ', creationDate: d.issued_at, keywords: o.id }, { footer: footer(d, 'upd') });
  L.title(`Универсальный передаточный документ № ${num}`, `${vat.updStatus === 1 ? `Счёт-фактура № ${num}` : `Передаточный документ № ${num}`} от ${fmtDate(d.issued_at)} · Статус ${vat.updStatus} — ${vat.updStatus === 1 ? 'счёт-фактура и передаточный документ (акт)' : 'передаточный документ (акт)'}`);
  L.kv([
    ['Исправление', d.correction ? `№ ${d.version - 1} от ${fmtDate(d.issued_at)} — ${d.correction.reason || ''}` : '—'],
    ['Продавец', orgLine(d.carrier)],
    ['Адрес продавца', orgAddress(d.carrier)],
    ['Грузоотправитель', '— (услуга)'],
    ['Грузополучатель', '— (услуга)'],
    ['К платёжно-расчётному документу', 'оплата через номинальный счёт платформы'],
    ['Покупатель', orgLine(d.customer)],
    ['Адрес покупателя', orgAddress(d.customer)],
    ['Валюта', 'Российский рубль, 643'],
  ], { size: 9 });
  L.section('Позиции');
  const cols = [
    { title: '№', width: 4, align: 'center' },
    { title: 'Наименование услуги', width: 34 },
    { title: 'Ед. изм.', width: 8, align: 'center' },
    { title: 'Кол-во', width: 6, align: 'right' },
    { title: 'Цена без НДС', width: 11, align: 'right' },
    { title: 'Стоимость без НДС', width: 11, align: 'right' },
    { title: 'Ставка', width: 7, align: 'center' },
    { title: 'Сумма НДС', width: 9, align: 'right' },
    { title: 'Стоимость с НДС', width: 11, align: 'right' },
  ];
  const vatCell = (v) => (vat.mode === 'vat' ? formatKop(v) : 'без НДС');
  L.table(cols, rows.map((r) => [String(r.n), r.name, `${r.okei} ${r.unit}`, String(r.qty), formatKop(r.price_net), formatKop(r.amount_net), r.vat_label, vatCell(r.vat), formatKop(r.amount_gross)]), {
    size: 8,
    totals: ['', 'Всего к оплате', '', '', '', formatKop(totals.net), '', vatCell(totals.vat), formatKop(totals.gross)],
  });
  L.space(4);
  L.text(`Всего к оплате: ${kopToWords(totals.gross)}${vat.mode === 'vat' ? `, в т. ч. НДС ${vat.label} — ${formatRub(totals.vat)}` : ', без НДС'}.`, { size: 9 });
  if (vat.warning) L.text(`Внимание: ${vat.warning}`, { size: 8.5, color: '#b42318' });
  L.section('Передача');
  L.kv([
    ['Основание передачи', `Договор-заявка № ${o.number} от ${fmtDate(o.created_at)}`],
    ['Данные о транспортировке', `ЭТрН № ${o.number}-ТН`],
    ['Дата оказания услуги', o.unloaded_at ? fmtDate(o.unloaded_at) : fmtDate(d.issued_at)],
    ['Режим НДС продавца (KYC)', vat.mode === 'vat' ? `плательщик НДС, ставка ${vat.label}` : 'не плательщик НДС / освобождён'],
  ], { size: 9 });
  signatureBlock(L, [
    { label: `Продавец: ${d.carrier?.legal_form === 'IP' ? 'индивидуальный предприниматель' : 'руководитель'}`, name: d.carrier?.name },
    { label: 'Услуги принял (покупатель)', name: d.customer?.name },
  ]);
  return L.toBuffer();
}

export function renderInvoice(d) {
  const o = d.order;
  const p = d.platform;
  const { totals, vat } = d.upd;
  const L = new PdfLayout({ title: `Счёт № ${o.number}`, subject: 'Счёт на оплату', creationDate: d.issued_at, keywords: o.id }, { footer: footer(d, 'invoice') });
  L.title(`Счёт на оплату № ${o.number}${d.version > 1 ? `/${d.version}` : ''}`, `от ${fmtDate(d.issued_at)}`);
  L.section('Получатель платежа');
  L.kv([
    ['Счёт', `Номинальный счёт ${p.name} (ст. 860.1 ГК РФ)`],
    ['Бенефициар', orgLine(d.carrier)],
    ['Банк', p.bank_name],
    ['БИК', p.bank_bik],
    ['Номинальный счёт', p.bank_account],
  ]);
  L.section('Плательщик');
  L.kv([['Плательщик', orgLine(d.customer)], ['Адрес', orgAddress(d.customer)]]);
  L.section('Услуги');
  L.table([
    { title: '№', width: 5, align: 'center' },
    { title: 'Наименование', width: 60 },
    { title: 'Кол-во', width: 10, align: 'right' },
    { title: 'Сумма, ₽', width: 25, align: 'right' },
  ], d.upd.rows.map((r) => [String(r.n), r.name, String(r.qty), formatKop(r.amount_gross)]), {
    totals: ['', vat.mode === 'vat' ? `Итого, в т. ч. НДС ${vat.label}: ${formatKop(totals.vat)}` : 'Итого, без НДС', '', formatKop(totals.gross)],
  });
  L.space(4);
  L.text(`К оплате: ${kopToWords(totals.gross)}.`, { size: 9.5, bold: true });
  L.text(`Назначение платежа: «Оплата по счёту № ${o.number}, рейс ${o.from_city} — ${o.to_city}, для бенефициара ИНН ${d.carrier?.inn || '—'}${vat.mode === 'vat' ? `, в т. ч. НДС ${vat.label}` : ', без НДС'}».`, { size: 9 });
  L.text('Деньги резервируются на номинальном счёте до выезда и перечисляются перевозчику на расчётный счёт после подтверждения выгрузки. Вознаграждение платформы выставляется отдельно (см. отчёт агента).', { size: 8.5, color: '#5b6776' });
  signatureBlock(L, [{ label: 'Перевозчик', name: d.carrier?.name }]);
  return L.toBuffer();
}

export function renderAgentReport(d) {
  const o = d.order;
  const c = d.commission;
  const L = new PdfLayout({ title: `Отчёт агента № ${o.number}`, subject: 'Отчёт агента', creationDate: d.issued_at, keywords: o.id }, { footer: footer(d, 'agent_report') });
  L.title(`Отчёт агента № ${o.number}${d.version > 1 ? `/${d.version}` : ''}`, `по рейсу ${o.from_city} — ${o.to_city} · от ${fmtDate(d.issued_at)}`);
  L.kv([
    ['Агент', orgLine(d.platform)],
    ['Принципал', orgLine(d.customer)],
    ['Основание', `Пользовательское соглашение платформы, тариф ${({ start: '«Старт»', business: '«Бизнес»', corp: '«Корп»' })[o.tariff] || o.tariff}`],
  ]);
  L.section('Исполнение поручения');
  L.table([
    { title: 'Операция', width: 60 },
    { title: 'Сумма, ₽', width: 40, align: 'right' },
  ], [
    ['Зарезервировано на номинальном счёте (фрахт)', formatKop(o.freight_kop)],
    ['Начислено за сверхнормативный простой', formatKop(o.downtime_kop)],
    ['Удержан штраф', formatKop(o.penalty_kop)],
    [`Перечислено перевозчику (${d.carrier?.name || '—'}) на расчётный счёт`, formatKop(o.total_kop)],
  ]);
  L.section('Вознаграждение агента');
  L.kv([
    ['Ставка', `${(o.commission_bp / 100).toFixed(2).replace('.', ',')} % от фрахта`],
    ['Сумма вознаграждения', `${formatRub(c.amount)}${c.label !== 'Без НДС' ? `, в т. ч. НДС ${c.label} — ${formatRub(c.vat)}` : ', без НДС'}`],
    ['Прописью', kopToWords(c.amount)],
  ]);
  L.text('Поручение исполнено полностью, принципал претензий к объёму и качеству услуг агента не имеет. При сбое API банка более 4 ч и ручном закрытии рейса арбитром вознаграждение агента равно 0 %.', { size: 8.5, color: '#5b6776' });
  signatureBlock(L, [
    { label: 'Агент', name: d.platform?.name },
    { label: 'Принципал', name: d.customer?.name },
  ]);
  return L.toBuffer();
}

/**
 * Сгенерировать файлы документа.
 * @returns {{ main: {data, mime, ext}, extra: [{suffix, data, mime, ext}], meta }}
 */
export function renderDocument(kind, d, { guidSeed } = {}) {
  switch (kind) {
    case 'contract': return { main: { data: renderContract(d), mime: 'application/pdf', ext: 'pdf' }, extra: [], meta: {} };
    case 'upd': return { main: { data: renderUpd(d), mime: 'application/pdf', ext: 'pdf' }, extra: [], meta: { totals: d.upd.totals, vat: { mode: d.vat.mode, rate: d.vat.rate, upd_status: d.vat.updStatus } } };
    case 'invoice': return { main: { data: renderInvoice(d), mime: 'application/pdf', ext: 'pdf' }, extra: [], meta: { amount_kop: d.upd.totals.gross } };
    case 'agent_report': return { main: { data: renderAgentReport(d), mime: 'application/pdf', ext: 'pdf' }, extra: [], meta: { commission_kop: d.commission.amount } };
    case 'etrn': {
      const { xml, fileId, number } = buildEtrnXml(d, { guidSeed, version: d.version, correction: d.correction });
      const data = Buffer.from(xml, 'utf8');
      // хэш XML нужен внутри PDF-визуализации — считается здесь же
      const xmlSha256 = sha256Hex(data);
      const pdf = renderEtrn(d, { fileId, xmlSha256, number });
      return { main: { data, mime: 'application/xml', ext: 'xml' }, extra: [{ suffix: '', data: pdf, mime: 'application/pdf', ext: 'pdf' }], meta: { file_id: fileId, number } };
    }
    default: throw new Error(`Генерация не поддерживается для типа ${kind}`);
  }
}
