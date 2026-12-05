// Деньги — целые копейки. Форматирование и сумма прописью (для счёта и УПД).

export function assertKop(v, name = 'сумма') {
  if (!Number.isSafeInteger(v)) throw new TypeError(`${name}: ожидаются целые копейки, получено ${v}`);
  return v;
}

/** 1234567 -> "12 345,67" (неразрывные пробелы заменены обычными — PDF/CSV-дружелюбно) */
export function formatKop(kop) {
  assertKop(kop);
  const neg = kop < 0;
  const a = Math.abs(kop);
  const rub = Math.floor(a / 100);
  const k = String(a % 100).padStart(2, '0');
  const r = String(rub).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${neg ? '−' : ''}${r},${k}`;
}

export const formatRub = (kop) => `${formatKop(kop)} ₽`;

const ONES_M = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const ONES_F = ['', 'одна', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const TEENS = ['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const TENS = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const HUNDREDS = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];

export function plural(n, one, few, many) {
  const n10 = n % 10;
  const n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return one;
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
  return many;
}

function triad(n, female) {
  const out = [];
  const h = Math.floor(n / 100);
  const t = Math.floor((n % 100) / 10);
  const o = n % 10;
  if (h) out.push(HUNDREDS[h]);
  if (t === 1) out.push(TEENS[o]);
  else {
    if (t) out.push(TENS[t]);
    if (o) out.push((female ? ONES_F : ONES_M)[o]);
  }
  return out;
}

const SCALES = [
  null,
  { forms: ['тысяча', 'тысячи', 'тысяч'], female: true },
  { forms: ['миллион', 'миллиона', 'миллионов'], female: false },
  { forms: ['миллиард', 'миллиарда', 'миллиардов'], female: false },
];

export function numberToWords(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('numberToWords: неотрицательное целое');
  if (n === 0) return 'ноль';
  const words = [];
  let scale = 0;
  let rest = n;
  const parts = [];
  while (rest > 0) {
    parts.push(rest % 1000);
    rest = Math.floor(rest / 1000);
  }
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const p = parts[i];
    if (!p) continue;
    scale = i;
    const s = SCALES[scale];
    words.push(...triad(p, s ? s.female : false));
    if (s) words.push(plural(p, ...s.forms));
  }
  return words.join(' ');
}

/** 1234567 -> "Двенадцать тысяч триста сорок пять рублей 67 копеек" */
export function kopToWords(kop) {
  assertKop(kop);
  const rub = Math.floor(Math.abs(kop) / 100);
  const k = Math.abs(kop) % 100;
  const w = numberToWords(rub);
  const s = `${w} ${plural(rub, 'рубль', 'рубля', 'рублей')} ${String(k).padStart(2, '0')} ${plural(k, 'копейка', 'копейки', 'копеек')}`;
  const full = (kop < 0 ? 'минус ' : '') + s;
  return full.charAt(0).toUpperCase() + full.slice(1);
}
