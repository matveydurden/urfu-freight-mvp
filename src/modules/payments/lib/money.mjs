// Деньги — только целые копейки (Number, безопасно до 9e15). Одно правило округления: half-up.
import { perr } from './errors.mjs';

export const MAX_KOP = 9_000_000_000_000_000 / 1000; // 9e12 коп = 90 млрд ₽ — с запасом для одного рейса

export function isKop(v) {
  return Number.isSafeInteger(v) && v >= 0 && v <= MAX_KOP;
}

export function assertKop(v, field = 'amount') {
  if (!isKop(v)) throw perr('INVALID_AMOUNT', `${field}: ожидается целое число копеек ≥ 0`, 400);
  return v;
}

/** «1 234,56» | 1234.56 | "1234.5" → 123456 коп. */
export function rubToKop(input, field = 'amount') {
  if (input === null || input === undefined || input === '') throw perr('INVALID_AMOUNT', `${field}: сумма не указана`, 400);
  const s = String(input).replace(/[\s ₽]/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw perr('INVALID_AMOUNT', `${field}: некорректная сумма «${input}»`, 400);
  const [r, k = ''] = s.split('.');
  const kop = Number(r) * 100 + Number((k + '00').slice(0, 2));
  return assertKop(kop, field);
}

export const kopToRub = (kop) => Math.round(kop) / 100;

export function formatRub(kop) {
  const neg = kop < 0;
  const abs = Math.abs(Math.round(kop));
  const r = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const k = String(abs % 100).padStart(2, '0');
  return `${neg ? '−' : ''}${r}${k === '00' ? '' : ',' + k} ₽`;
}

/** Доля в базисных пунктах (300 = 3%), округление half-up до копейки. */
export function bpOf(kop, bp) {
  assertKop(kop);
  if (!Number.isInteger(bp) || bp < 0 || bp > 10000) throw perr('INVALID_RATE', 'Ставка комиссии вне диапазона 0–100%', 400);
  return Number((BigInt(kop) * BigInt(bp) + 5000n) / 10000n);
}
