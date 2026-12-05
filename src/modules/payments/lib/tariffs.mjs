// Тарифы заказчика (ТЗ 3.2): ставка комиссии рейса определяется здесь и только здесь.
// Порядок: ставка из заказа (commission_bp, её ставит ядро/pricing при создании) → ctx.adapters 'pricing'
// (если модуль pricing зарегистрирует getTariff(code) — ответ проверяется) → справочник ядра.
// Водителям/перевозчикам 0 ₽ всегда: комиссия начисляется заказчику сверх фрахта.
import { perr } from './errors.mjs';
import { TARIFFS as CORE_TARIFFS } from '../../../core/tariffs.mjs';

// Значения берутся из справочника ядра (src/core/tariffs.mjs) — один источник правды на всё приложение.
export const TARIFFS = Object.freeze(Object.fromEntries(Object.values(CORE_TARIFFS).map((t) => [t.code, Object.freeze({ code: t.code, title: t.label, commissionBp: t.commissionBp, monthlyFeeKop: t.monthlyFeeKop })])));

const ALIASES = { старт: 'start', бизнес: 'business', корп: 'corp', corporate: 'corp', 'корпоративный': 'corp' };

export function normalizeTariffCode(code) {
  const c = String(code ?? '').trim().toLowerCase();
  const k = TARIFFS[c] ? c : ALIASES[c];
  if (!k) throw perr('UNKNOWN_TARIFF', `Неизвестный тариф заказчика: «${code}»`, 400);
  return k;
}

export function getLocalTariff(code) {
  return { ...TARIFFS[normalizeTariffCode(code)], source: 'local' };
}

function validTariff(t) {
  return t && Number.isInteger(t.commissionBp) && t.commissionBp >= 0 && t.commissionBp <= 10000;
}

/**
 * Источник комиссии. pricing (если есть) → иначе локальный справочник.
 * @param {{pricing?: {getTariff?: Function}, log?: object}} deps
 */
export function createCommissionSource({ pricing, log } = {}) {
  return {
    async resolve(code, { customerId } = {}) {
      const key = normalizeTariffCode(code);
      if (pricing && typeof pricing.getTariff === 'function') {
        try {
          const t = await pricing.getTariff(key, { customerId });
          if (validTariff(t)) {
            return {
              code: key,
              title: t.title || TARIFFS[key].title,
              commissionBp: t.commissionBp,
              monthlyFeeKop: Number.isInteger(t.monthlyFeeKop) ? t.monthlyFeeKop : TARIFFS[key].monthlyFeeKop,
              source: 'pricing',
            };
          }
          log?.warn('payments: pricing.getTariff вернул некорректный тариф, берём локальный справочник', { code: key });
        } catch (e) {
          log?.warn('payments: pricing.getTariff недоступен, берём локальный справочник', { error: e.message });
        }
      }
      return getLocalTariff(key);
    },
  };
}

/**
 * Единственная точка, где определяется фактическая ставка комиссии рейса.
 * При включённом fallback-рубильнике комиссия платформы = 0% (ТЗ 3.5).
 */
export function effectiveCommissionBp(tariffBp, { fallbackActive = false } = {}) {
  return fallbackActive ? 0 : tariffBp;
}
