// Начисление простоя. Деньги — в копейках (целые), чтобы не терять точность.
//
// Правило по умолчанию (всё в конфиге):
//  - норматив считается на каждую точку отдельно: 240 мин на погрузке и 240 мин на выгрузке
//    (scope = 'per_zone'); вариант 'per_trip' — один общий норматив на сумму простоя рейса;
//  - сверхнормативные минуты округляются до шага 15 мин вверх («каждые начатые 15 минут», roundMode = 'ceil');
//    варианты 'floor' и 'nearest';
//  - сумма = оплачиваемые минуты / 60 × ставка ₽/ч, округление до копейки (половина — вверх).
//  - в сумму идёт только закрытый визит (машина выехала из геозоны); по открытому визиту показывается прогноз.

export const DEFAULT_DEMURRAGE = Object.freeze({
  normMinutes: 240,
  roundStepMinutes: 15,
  roundMode: 'ceil',
  scope: 'per_zone',
  ratePerHourRub: 1000,
});

export function roundMinutes(minutes, step, mode = 'ceil') {
  if (minutes <= 0) return 0;
  if (!step || step <= 1) return Math.ceil(minutes);
  const q = minutes / step;
  const n = mode === 'floor' ? Math.floor(q) : mode === 'nearest' ? Math.round(q) : Math.ceil(q - 1e-9);
  return n * step;
}

export function overNormMinutes(dwellMinutes, normMinutes) {
  return Math.max(0, Math.floor(dwellMinutes) - normMinutes);
}

export function amountKopecks(billableMinutes, ratePerHourRub) {
  // целочисленно, как смарт-контракт (JS и Go): half-up = floor((мин × коп/ч + 30) / 60)
  const rateKop = Math.round(ratePerHourRub * 100);
  return Math.floor((billableMinutes * rateKop + 30) / 60);
}

/**
 * @param {Array<{zone:string, minutes:number}>} dwells — минуты внутри каждой зоны
 * @returns {{lines:Array, billableMinutes:number, dwellMinutes:number, amountKop:number}}
 */
export function calcDemurrage(dwells, cfg = {}) {
  const c = { ...DEFAULT_DEMURRAGE, ...cfg };
  if (c.scope === 'per_trip') {
    const dwellMinutes = dwells.reduce((s, d) => s + Math.floor(d.minutes), 0);
    const over = overNormMinutes(dwellMinutes, c.normMinutes);
    const billableMinutes = roundMinutes(over, c.roundStepMinutes, c.roundMode);
    const amountKop = amountKopecks(billableMinutes, c.ratePerHourRub);
    return {
      lines: [{ zone: 'trip', dwellMinutes, overMinutes: over, billableMinutes, amountKop }],
      dwellMinutes,
      billableMinutes,
      amountKop,
    };
  }
  const lines = dwells.map((d) => {
    const dwellMinutes = Math.floor(d.minutes);
    const over = overNormMinutes(dwellMinutes, c.normMinutes);
    const billableMinutes = roundMinutes(over, c.roundStepMinutes, c.roundMode);
    return { zone: d.zone, dwellMinutes, overMinutes: over, billableMinutes, amountKop: amountKopecks(billableMinutes, c.ratePerHourRub) };
  });
  return {
    lines,
    dwellMinutes: lines.reduce((s, l) => s + l.dwellMinutes, 0),
    billableMinutes: lines.reduce((s, l) => s + l.billableMinutes, 0),
    amountKop: lines.reduce((s, l) => s + l.amountKop, 0),
  };
}

/**
 * Дельта к уже начисленному (повторная доставка тех же точек не удваивает сумму).
 * Если пересчёт после поздних точек дал меньше — возвращается отрицательная корректировка.
 */
export function accrualDelta(previous, next) {
  const prevKop = previous?.amountKop ?? 0;
  const prevMin = previous?.billableMinutes ?? 0;
  return { deltaKop: next.amountKop - prevKop, deltaMinutes: next.billableMinutes - prevMin, changed: next.amountKop !== prevKop || next.billableMinutes !== prevMin };
}

export const kopToRub = (kop) => Math.round(kop) / 100;
