// Справочник правил штрафов перевозчика (значения для пилота — утвердить с владельцем, см. docs/payments.md).
// Штраф уменьшает выплату перевозчику; остаток резерва возвращается заказчику.
import { perr } from './errors.mjs';
import { bpOf, assertKop } from './money.mjs';

export const PENALTY_RULES = Object.freeze({
  late_loading: { code: 'late_loading', title: 'Опоздание на погрузку', kind: 'per_hour', rateKopPerHour: 50_000, capBp: 1000 },
  late_delivery: { code: 'late_delivery', title: 'Опоздание на выгрузку', kind: 'per_hour', rateKopPerHour: 100_000, capBp: 1500 },
  docs_late: { code: 'docs_late', title: 'ЭТрН/документы не подписаны в срок', kind: 'fixed', amountKop: 200_000 },
  seal_broken: { code: 'seal_broken', title: 'Нарушение пломбы', kind: 'percent', bp: 500 },
  route_deviation: { code: 'route_deviation', title: 'Отклонение от маршрута без согласования', kind: 'fixed', amountKop: 300_000 },
  cargo_shortage: { code: 'cargo_shortage', title: 'Недостача / повреждение груза (по акту)', kind: 'manual', capBp: 10000 },
});

/**
 * Сумма штрафа по правилу.
 * @param {string} code
 * @param {{freightKop:number, hours?:number, amountKop?:number}} p
 */
export function computePenalty(code, { freightKop, hours, amountKop } = {}) {
  const rule = PENALTY_RULES[code];
  if (!rule) throw perr('UNKNOWN_PENALTY_RULE', `Неизвестное правило штрафа: «${code}»`, 400);
  assertKop(freightKop, 'freightKop');
  let kop;
  switch (rule.kind) {
    case 'fixed':
      kop = rule.amountKop;
      break;
    case 'percent':
      kop = bpOf(freightKop, rule.bp);
      break;
    case 'per_hour': {
      const h = Number(hours);
      if (!Number.isFinite(h) || h <= 0) throw perr('INVALID_PENALTY', 'Укажите количество часов (> 0)', 400);
      kop = Math.round(h * rule.rateKopPerHour);
      break;
    }
    case 'manual':
      kop = assertKop(amountKop, 'amountKop');
      if (kop <= 0) throw perr('INVALID_PENALTY', 'Укажите сумму штрафа по акту', 400);
      break;
    default:
      throw perr('UNKNOWN_PENALTY_RULE', 'Неизвестный вид правила', 400);
  }
  if (rule.capBp !== undefined) kop = Math.min(kop, bpOf(freightKop, rule.capBp));
  return { code, title: rule.title, amountKop: kop };
}
