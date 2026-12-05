// Тарифы заказчика (ТЗ 3.2). Водителям — 0 ₽. Абонплата — в месяц (допущение: в ТЗ период не указан).
export const TARIFFS = {
  start: { code: 'start', label: 'Старт', monthlyFeeKop: 0, commissionBp: 300 },
  business: { code: 'business', label: 'Бизнес', monthlyFeeKop: 39000_00, commissionBp: 150 },
  corp: { code: 'corp', label: 'Корп', monthlyFeeKop: 79000_00, commissionBp: 100 },
};

/** Комиссия в копейках: от фрахта, округление до копейки (half-up). bp — базисные пункты (300 = 3%). */
export function commissionKop(freightKop, bp) {
  return Math.round((Number(freightKop) * Number(bp)) / 10000);
}

export const BODY_TYPES = {
  shalanda: 'Шаланда',
  tent_top: 'Тент (верхняя загрузка)',
  tent: 'Тент',
  bort: 'Бортовой',
};
export const LENGTHS = [6, 12, 13.6];

export const UFO_REGIONS = {
  66: 'Свердловская область',
  74: 'Челябинская область',
  45: 'Курганская область',
  72: 'Тюменская область',
  86: 'Ханты-Мансийский АО — Югра',
  89: 'Ямало-Ненецкий АО',
};
