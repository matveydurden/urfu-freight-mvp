// Валидация ИНН по контрольным суммам (алгоритм ФНС). Чистые функции, без сети.
// 10 цифр — юрлицо, 12 цифр — ИП / физлицо.

const W10 = [2, 4, 10, 3, 5, 9, 4, 6, 8];
const W11 = [7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
const W12 = [3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8];

function checkDigit(digits, weights) {
  let sum = 0;
  for (let i = 0; i < weights.length; i++) sum += digits[i] * weights[i];
  return (sum % 11) % 10;
}

/** Убирает пробелы/дефисы, которые часто встречаются в выгрузках. */
export function normalizeInn(raw) {
  return String(raw ?? '').replace(/[\s -]/g, '');
}

/**
 * Проверка ИНН.
 * @returns {{ok: true, inn: string, type: 'legal'|'individual'} | {ok: false, inn: string, error: string}}
 */
export function validateInn(raw) {
  const inn = normalizeInn(raw);
  if (!inn) return { ok: false, inn, error: 'ИНН не указан' };
  if (!/^\d+$/.test(inn)) return { ok: false, inn, error: 'ИНН должен состоять только из цифр' };
  if (inn.length !== 10 && inn.length !== 12) {
    return { ok: false, inn, error: `ИНН должен содержать 10 (юрлицо) или 12 (ИП) цифр, сейчас ${inn.length}` };
  }
  if (/^0{10,12}$/.test(inn)) return { ok: false, inn, error: 'ИНН из одних нулей недопустим' };
  // Код региона «00» не выдаётся ФНС, но допускается: демо-данные ядра используют его, чтобы не совпасть с реальными ИНН.
  const d = [...inn].map(Number);
  if (inn.length === 10) {
    if (checkDigit(d, W10) !== d[9]) return { ok: false, inn, error: 'Неверная контрольная сумма ИНН' };
    return { ok: true, inn, type: 'legal' };
  }
  if (checkDigit(d, W11) !== d[10] || checkDigit(d, W12) !== d[11]) {
    return { ok: false, inn, error: 'Неверная контрольная сумма ИНН' };
  }
  return { ok: true, inn, type: 'individual' };
}

export const isValidInn = (raw) => validateInn(raw).ok;

/**
 * Дописывает контрольные цифры к префиксу (9 цифр -> ИНН юрлица, 10 цифр -> ИНН ИП).
 * Используется для генерации вымышленных, но валидных ИНН в моках и демо-данных.
 */
export function completeInn(prefix) {
  const p = String(prefix);
  if (!/^\d{9}$|^\d{10}$/.test(p)) throw new Error('Префикс ИНН — 9 или 10 цифр');
  const d = [...p].map(Number);
  if (p.length === 9) return p + checkDigit(d, W10);
  const c11 = checkDigit(d, W11);
  const c12 = checkDigit([...d, c11], W12);
  return p + c11 + c12;
}

/** Код субъекта РФ по первым двум цифрам ИНН (код налоговой инспекции). */
export const innRegionCode = (inn) => normalizeInn(inn).slice(0, 2);
