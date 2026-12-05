// Оценка результата автопроверки по ИНН (любой провайдер приводится к одной форме).
// Форма ответа адаптера:
// { provider, inn, found, type: 'legal'|'individual', name, ogrn, kpp, okved_main, region_code, address,
//   registered_at, status: 'active'|'liquidating'|'liquidated'|'bankrupt'|'reorganizing'|'unknown',
//   vat: 'vat'|'no_vat'|null, tax_system, debts_kop: number|null, penalties_kop: number|null, notes: string[] }

export const STATUS_LABELS = {
  active: 'Действует',
  liquidating: 'В процессе ликвидации',
  liquidated: 'Ликвидирована',
  bankrupt: 'Банкротство',
  reorganizing: 'Реорганизация',
  unknown: 'Статус не определён',
};

export const DEBT_REVIEW_THRESHOLD_KOP = 100_000_00; // 100 000 ₽ — выше уходит на ручную проверку
export const DEBT_FAIL_THRESHOLD_KOP = 1_000_000_00; // 1 млн ₽ — отказ

/**
 * @returns {{kyc_status:'passed'|'failed'|'manual_review', reasons:string[], warnings:string[]}}
 */
export function assessKyc(r, { kind = 'carrier' } = {}) {
  const reasons = [];
  const warnings = [];
  if (!r || !r.found) return { kyc_status: 'failed', reasons: ['Организация не найдена в ЕГРЮЛ/ЕГРИП'], warnings };
  if (r.status === 'liquidated' || r.status === 'bankrupt') reasons.push(STATUS_LABELS[r.status]);
  const debts = Number(r.debts_kop || 0) + Number(r.penalties_kop || 0);
  if (debts >= DEBT_FAIL_THRESHOLD_KOP) reasons.push(`Долги по налогам и взносам ${formatRub(debts)}`);
  if (reasons.length) return { kyc_status: 'failed', reasons, warnings };

  const review = [];
  if (r.status === 'liquidating' || r.status === 'reorganizing' || r.status === 'unknown') review.push(STATUS_LABELS[r.status]);
  if (debts >= DEBT_REVIEW_THRESHOLD_KOP) review.push(`Долги ${formatRub(debts)} — нужна проверка админом`);
  if (debts > 0 && debts < DEBT_REVIEW_THRESHOLD_KOP) warnings.push(`Небольшая задолженность ${formatRub(debts)}`);
  if (r.debts_kop === null || r.debts_kop === undefined) warnings.push('Провайдер не вернул сведения о долгах');
  if (r.vat === null || r.vat === undefined) warnings.push('Режим НДС не определён — уточнить у контрагента');
  if (kind === 'carrier' && r.okved_main && !String(r.okved_main).startsWith('49.4')) {
    warnings.push(`Основной ОКВЭД ${r.okved_main} — не грузоперевозки (49.41)`);
  }
  if (review.length) return { kyc_status: 'manual_review', reasons: review, warnings };
  return { kyc_status: 'passed', reasons: [], warnings };
}

export function formatRub(kop) {
  return `${Math.round(Number(kop) / 100).toLocaleString('ru-RU')} ₽`;
}

export const VAT_LABELS = { vat: 'с НДС', no_vat: 'без НДС' };
