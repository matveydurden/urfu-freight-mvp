// Тарифы заказчика (ТЗ п.3.2) и комиссия платформы. Деньги — целые копейки, проценты — базисные пункты.
// Водителям 0 ₽. При ручном fallback (сбой банка > 4 ч) комиссия = 0 (ТЗ п.3.5).

export const TARIFFS = {
  start: { code: 'start', name: 'Старт', monthly_fee_kop: 0, commission_bp: 300 },
  business: { code: 'business', name: 'Бизнес', monthly_fee_kop: 39_000_00, commission_bp: 150 },
  corp: { code: 'corp', name: 'Корп', monthly_fee_kop: 79_000_00, commission_bp: 100 },
};
export const TARIFF_CODES = Object.keys(TARIFFS);

export function getTariff(code) {
  const t = TARIFFS[code];
  if (!t) throw Object.assign(new Error(`Неизвестный тариф: ${code}. Доступны: ${TARIFF_CODES.join(', ')}`), { statusCode: 400 });
  return t;
}

/** Комиссия платформы с фрахта: round(freight × bp / 10000), половина копейки — вверх. */
export function commissionKop(freightKop, tariffCode = 'start', { fallback = false } = {}) {
  const t = getTariff(tariffCode);
  const f = Number(freightKop);
  if (!Number.isInteger(f) || f < 0) throw Object.assign(new Error('Фрахт — неотрицательное целое число копеек'), { statusCode: 400 });
  if (fallback) return 0;
  return Math.floor((f * t.commission_bp + 5000) / 10000);
}

/** Расходы заказчика на платформу за месяц при обороте фрахта turnoverKop. */
export function monthlyCostKop(turnoverKop, tariffCode) {
  const t = getTariff(tariffCode);
  return t.monthly_fee_kop + commissionKop(turnoverKop, tariffCode);
}

/** Самый выгодный тариф при месячном обороте (при равенстве — более простой). */
export function recommendTariff(turnoverKop) {
  return TARIFF_CODES.map((code) => ({ code, cost_kop: monthlyCostKop(turnoverKop, code) }))
    .reduce((best, x) => (x.cost_kop < best.cost_kop ? x : best));
}

/** Точки безубыточности: оборот, с которого следующий тариф выгоднее. Старт→Бизнес 2,6 млн ₽, Бизнес→Корп 8 млн ₽. */
export function breakEvenKop(lower, higher) {
  const a = getTariff(lower);
  const b = getTariff(higher);
  return Math.round(((b.monthly_fee_kop - a.monthly_fee_kop) * 10000) / (a.commission_bp - b.commission_bp));
}

/** Сводка по всем тарифам для суммы фрахта. */
export function commissionTable(freightKop) {
  return TARIFF_CODES.map((code) => {
    const t = TARIFFS[code];
    const c = commissionKop(freightKop, code);
    return { code, name: t.name, monthly_fee_kop: t.monthly_fee_kop, commission_bp: t.commission_bp, commission_kop: c, total_kop: freightKop + c };
  });
}
