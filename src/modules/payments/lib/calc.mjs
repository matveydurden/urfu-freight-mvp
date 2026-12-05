// Расчёт резерва, итога и расщепления. Чистые функции, всё в копейках.
//
// Модель денег (решение модуля, см. docs/payments.md):
//   резерв          = 100% фрахта + комиссия платформы на фрахт (водителю 0 ₽ — комиссию несёт заказчик);
//   итог рейса      = фрахт + простой − штраф (та же формула, что в DLT-смарт-контракте; штраф > фрахт+простой — ошибка);
//   комиссия        = ставка тарифа × итог (при fallback ставка = 0);
//   к списанию      = итог + комиссия; если больше резерва — доначисление (top-up), если меньше — возврат заказчику;
//   ноги расщепления: перевозчику = итог, платформе = комиссия, заказчику = остаток (вычисляется последним),
//   поэтому сумма ног всегда равна списанному (резерв + доначисление).
import { perr } from './errors.mjs';
import { assertKop, bpOf } from './money.mjs';

export function computeReserve({ freightKop, commissionBp }) {
  assertKop(freightKop, 'freightKop');
  if (freightKop <= 0) throw perr('INVALID_AMOUNT', 'Фрахт должен быть больше нуля', 400);
  const commissionKop = bpOf(freightKop, commissionBp);
  return { freightKop, commissionBp, commissionKop, holdKop: freightKop + commissionKop };
}

export function computeTotal({ freightKop, demurrageKop = 0, penaltyKop = 0 }) {
  assertKop(freightKop, 'freightKop');
  assertKop(demurrageKop, 'demurrageKop');
  assertKop(penaltyKop, 'penaltyKop');
  const totalKop = freightKop + demurrageKop - penaltyKop;
  if (totalKop < 0) {
    throw perr('PENALTY_EXCEEDS_AMOUNT', 'Штраф больше суммы фрахта и простоя', 409, { freightKop, demurrageKop, penaltyKop });
  }
  return { freightKop, demurrageKop, penaltyKop, totalKop };
}

/**
 * Расщепление.
 * @param {object} p
 * @param {number} p.freightKop
 * @param {number} [p.demurrageKop]
 * @param {number} [p.penaltyKop]
 * @param {number} p.commissionBp    уже эффективная ставка (после effectiveCommissionBp)
 * @param {number} p.heldKop         сколько уже удержано на номинальном счёте
 * @param {number|null} [p.carrierOverrideKop]  решение арбитра: сколько получает перевозчик (0..итог)
 */
export function computeSettlement({ freightKop, demurrageKop = 0, penaltyKop = 0, commissionBp, heldKop, carrierOverrideKop = null }) {
  const t = computeTotal({ freightKop, demurrageKop, penaltyKop });
  assertKop(heldKop, 'heldKop');
  let carrierKop = t.totalKop;
  if (carrierOverrideKop !== null && carrierOverrideKop !== undefined) {
    assertKop(carrierOverrideKop, 'carrierKop');
    if (carrierOverrideKop > t.totalKop) {
      throw perr('INVALID_DECISION', 'Сумма перевозчику не может превышать итог рейса', 400, { totalKop: t.totalKop });
    }
    carrierKop = carrierOverrideKop;
  }
  const commissionKop = bpOf(carrierKop, commissionBp);
  const requiredKop = carrierKop + commissionKop;
  const topUpKop = Math.max(0, requiredKop - heldKop);
  const fundedKop = heldKop + topUpKop;
  const refundKop = fundedKop - carrierKop - commissionKop; // остаток — последней ногой
  return {
    ...t,
    commissionBp,
    carrierKop,
    commissionKop,
    requiredKop,
    heldKop,
    topUpKop,
    fundedKop,
    refundKop,
  };
}

/** Ноги расщепления (только ненулевые), в фиксированном порядке. */
export function settlementLegs(s, { carrier, platform, payer }) {
  const legs = [];
  if (s.carrierKop > 0) legs.push({ kind: 'carrier', amountKop: s.carrierKop, recipient: carrier });
  if (s.commissionKop > 0) legs.push({ kind: 'platform', amountKop: s.commissionKop, recipient: platform });
  if (s.refundKop > 0) legs.push({ kind: 'refund', amountKop: s.refundKop, recipient: payer });
  return legs;
}
