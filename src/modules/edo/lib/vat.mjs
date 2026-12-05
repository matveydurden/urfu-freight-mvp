// Расчёт НДС для УПД. Деньги — целые копейки, округление «половина вверх» по каждой строке,
// итоги — сумма строк (как в 1С и в формате УПД ФНС).
//
// Ставки (НК РФ, ред. на 2026 г.): базовая 22 % (с 01.01.2026, ранее 20 %), льготная 10 %,
// 0 % (экспорт/международные перевозки), УСН-плательщики НДС — 5 % или 7 % (без права вычета),
// «Без НДС» — освобождённые (УСН до порога, ст. 145 НК) и прочие неплательщики.
// Базовая ставка берётся из конфигурации (EDO_VAT_BASE_RATE), а не зашивается в код.
import { assertKop } from './money.mjs';

export const ALLOWED_RATES = [0, 5, 7, 10, 20, 22];
export const DEFAULT_BASE_RATE = 22;

/** round(x / y) половина вверх для неотрицательных целых */
function divRoundHalfUp(x, y) {
  return Math.floor((2 * x + y) / (2 * y));
}

/**
 * Режим НДС продавца по данным KYC (organizations.tax_regime / kyc_result.vat_rate / meta.vat_rate).
 * @returns {{mode:'vat'|'no_vat', rate:number|null, label:string, updStatus:1|2, warning?:string}}
 */
export function resolveVat(org, { baseRate = DEFAULT_BASE_RATE } = {}) {
  // onboarding пишет organizations.tax_regime и kyc_result.vat ('vat'|'no_vat')
  const kv = org?.kyc_result?.vat;
  const regime = org?.tax_regime || org?.kyc_result?.tax_regime || (kv === 'vat' || kv === 'no_vat' ? kv : null);
  if (regime === 'no_vat') return { mode: 'no_vat', rate: null, label: 'Без НДС', updStatus: 2 };
  if (regime === 'vat') {
    const custom = org?.kyc_result?.vat_rate ?? org?.meta?.vat_rate;
    const rate = custom !== undefined && custom !== null && ALLOWED_RATES.includes(Number(custom)) ? Number(custom) : baseRate;
    if (!ALLOWED_RATES.includes(rate)) throw new RangeError(`Недопустимая ставка НДС: ${rate}`);
    return { mode: 'vat', rate, label: `${rate}%`, updStatus: 1 };
  }
  return {
    mode: 'no_vat',
    rate: null,
    label: 'Без НДС',
    updStatus: 2,
    warning: 'Режим НДС продавца не определён в KYC — документ сформирован «Без НДС», требуется проверка',
  };
}

/**
 * НДС по одной сумме.
 * included=true — сумма уже включает НДС (НДС «в том числе»); false — НДС начисляется сверху.
 */
export function vatOnAmount(amountKop, rate, { included = true } = {}) {
  assertKop(amountKop, 'amount');
  if (amountKop < 0) throw new RangeError('Сумма строки УПД не может быть отрицательной');
  if (rate === null || rate === undefined) return { net: amountKop, vat: 0, gross: amountKop };
  if (rate === 0) return { net: amountKop, vat: 0, gross: amountKop };
  if (included) {
    const vat = divRoundHalfUp(amountKop * rate, 100 + rate);
    return { net: amountKop - vat, vat, gross: amountKop };
  }
  const vat = divRoundHalfUp(amountKop * rate, 100);
  return { net: amountKop, vat, gross: amountKop + vat };
}

/**
 * Строки УПД из данных рейса: фрахт (за вычетом штрафа — уменьшение стоимости услуги) + простой сверх норматива.
 * Итог «с НДС» = total_kop рейса (фрахт + простой − штраф) при ценах «с НДС».
 */
export function buildUpdLines(order) {
  const freight = assertKop(Number(order.freight_kop), 'freight_kop');
  const penalty = Number(order.penalty_kop || 0);
  const downtime = Number(order.downtime_kop || 0);
  const route = `${order.from_city || '—'} — ${order.to_city || '—'}`;
  const lines = [];
  const freightNet = freight - penalty;
  if (freightNet < 0) throw new RangeError('Штраф превышает фрахт');
  lines.push({
    code: 'freight',
    name: `Транспортно-экспедиционная услуга: перевозка груза по маршруту ${route}, рейс № ${order.number || order.id}${penalty > 0 ? ' (стоимость уменьшена на сумму штрафа)' : ''}`,
    unit: 'усл. ед.',
    okei: '876',
    qty: 1,
    amount: freightNet,
  });
  if (downtime > 0) {
    const minutes = Number(order.downtime_billable_minutes || 0);
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    lines.push({
      code: 'downtime',
      name: `Сверхнормативный простой транспортного средства${minutes ? ` (${h} ч ${String(m).padStart(2, '0')} мин)` : ''}`,
      unit: 'усл. ед.',
      okei: '876',
      qty: 1,
      amount: downtime,
    });
  }
  return lines;
}

/**
 * Расчёт УПД: по каждой строке net/vat/gross, итоги — сумма строк.
 * @param lines [{name, unit, qty, amount}] — amount в копейках (с НДС при included=true, без НДС при false)
 * @param vatInfo результат resolveVat
 */
export function computeUpd(lines, vatInfo, { included = true } = {}) {
  const rate = vatInfo.mode === 'vat' ? vatInfo.rate : null;
  const rows = lines.map((l, i) => {
    const { net, vat, gross } = vatOnAmount(l.amount, rate, { included });
    const qty = l.qty || 1;
    return {
      n: i + 1,
      code: l.code,
      name: l.name,
      unit: l.unit || 'усл. ед.',
      okei: l.okei || '876',
      qty,
      price_net: Math.round(net / qty),
      amount_net: net,
      vat_label: vatInfo.label,
      vat_rate: rate,
      vat,
      amount_gross: gross,
    };
  });
  const totals = rows.reduce((t, r) => ({ net: t.net + r.amount_net, vat: t.vat + r.vat, gross: t.gross + r.amount_gross }), { net: 0, vat: 0, gross: 0 });
  return { rows, totals, vat: vatInfo, included };
}
