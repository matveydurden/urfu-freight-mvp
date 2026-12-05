// Калькулятор «Вилка цены»: min–max фрахта по пробегу, справочнику ставок (price_corridors ядра),
// типу кузова, длине, тоннажу и металлу. Деньги — целые копейки, вилка округляется до 100 ₽ (min вниз, max вверх).

export const METALS = [
  { code: 'rebar', name: 'Арматура (прутки 11,7 м)', min_length_m: 12, need_koniki: false, coef: 1.0, bodies: ['shalanda', 'tent_top', 'bort'] },
  { code: 'sheet', name: 'Лист г/к, х/к', min_length_m: 6, need_koniki: false, coef: 1.0, bodies: ['shalanda', 'tent_top', 'bort', 'tent'] },
  { code: 'coil', name: 'Рулонная сталь', min_length_m: 6, need_koniki: false, coef: 1.1, bodies: ['shalanda', 'tent_top'] },
  { code: 'pipe', name: 'Трубы', min_length_m: 12, need_koniki: true, coef: 1.08, bodies: ['shalanda', 'tent_top', 'bort'] },
  { code: 'beam', name: 'Балка, швеллер', min_length_m: 12, need_koniki: false, coef: 1.05, bodies: ['shalanda', 'tent_top', 'bort'] },
  { code: 'profile', name: 'Уголок, профильная труба', min_length_m: 6, need_koniki: false, coef: 1.0, bodies: ['shalanda', 'tent_top', 'bort'] },
  { code: 'wire', name: 'Катанка, проволока', min_length_m: 6, need_koniki: false, coef: 1.0, bodies: ['shalanda', 'tent_top', 'bort', 'tent'] },
];

/** Типовая грузоподъёмность по длине кузова — для автоподбора машины. */
export const TYPICAL_CAPACITY_T = { 6: 10, 12: 20, 13.6: 25 };
export const LENGTHS_M = [6, 12, 13.6];
export const MAX_WEIGHT_T = 25;

// Начальный справочник ставок, ₽/км → копейки (засевается миграцией 021 в price_corridors ядра).
// region_code = null — весь УрФО; ЯНАО/ХМАО — повышенные ставки (северный завоз, плечо порожняка).
const rub = (x) => Math.round(x * 100);
export const DEFAULT_CORRIDORS = [
  ['shalanda', 13.6, 85, 110, 18000], ['shalanda', 12, 78, 100, 16000], ['shalanda', 6, 55, 75, 9000],
  ['tent_top', 13.6, 90, 115, 19000], ['tent_top', 12, 82, 105, 17000], ['tent_top', 6, 58, 78, 9500],
  ['tent', 13.6, 75, 95, 16000], ['tent', 12, 70, 90, 15000], ['tent', 6, 50, 68, 8500],
  ['bort', 13.6, 80, 100, 17000], ['bort', 12, 75, 95, 16000], ['bort', 6, 52, 70, 9000],
].map(([body_type, length_m, mn, mx, minOrder]) => ({
  region_code: null, body_type, length_m, rate_min_kop_per_km: rub(mn), rate_max_kop_per_km: rub(mx), min_order_kop: rub(minOrder),
})).concat([
  ['86', 'shalanda', 13.6, 100, 130, 22000], ['86', 'tent_top', 13.6, 105, 135, 23000],
  ['89', 'shalanda', 13.6, 115, 150, 26000], ['89', 'tent_top', 13.6, 120, 155, 27000],
].map(([region_code, body_type, length_m, mn, mx, minOrder]) => ({
  region_code, body_type, length_m, rate_min_kop_per_km: rub(mn), rate_max_kop_per_km: rub(mx), min_order_kop: rub(minOrder),
})));

export function metalByCode(code, metals = METALS) {
  const m = metals.find((x) => x.code === code);
  if (!m) throw Object.assign(new Error(`Неизвестный тип металла: ${code}`), { statusCode: 400 });
  return m;
}

/** Коэффициент тоннажа: тяжелее груз — выше расход и износ. */
export function tonnageCoef(weightT) {
  if (weightT <= 10) return 1.0;
  if (weightT <= 20) return 1.05;
  return 1.1;
}

export function validateWeight(w) {
  const n = Math.round(Number(String(w ?? '').replace(',', '.')) * 10) / 10;
  if (!Number.isFinite(n) || n <= 0) throw Object.assign(new Error('Вес груза — положительное число, т'), { statusCode: 400 });
  if (n > MAX_WEIGHT_T) throw Object.assign(new Error(`Вес ${n} т больше одной машины (${MAX_WEIGHT_T} т) — разбейте на несколько рейсов`), { statusCode: 400 });
  return n;
}

/**
 * Требования к машине: явный выбор заказчика или автоподбор — минимальная длина,
 * которая вмещает металл по длине и груз по весу.
 */
export function resolveVehicleSpec({ metal, weight_t, body_type, length_m, need_koniki }) {
  const m = typeof metal === 'string' ? metalByCode(metal) : metal;
  const w = validateWeight(weight_t);
  const body = body_type || m.bodies[0];
  if (!m.bodies.includes(body)) {
    throw Object.assign(new Error(`Кузов «${body}» не подходит для груза «${m.name}»`), { statusCode: 400 });
  }
  let len;
  if (length_m !== undefined && length_m !== null && length_m !== '') {
    len = LENGTHS_M.find((l) => Math.abs(l - Number(length_m)) < 1e-9);
    if (!len) throw Object.assign(new Error('Длина кузова: 6, 12 или 13,6 м'), { statusCode: 400 });
    if (len < m.min_length_m) throw Object.assign(new Error(`Для груза «${m.name}» нужен кузов от ${m.min_length_m} м`), { statusCode: 400 });
  } else {
    len = LENGTHS_M.find((l) => l >= m.min_length_m && TYPICAL_CAPACITY_T[l] >= w);
  }
  // body_explicit=false: заказчик не выбрал кузов — вилка по первому подходящему, подбор по любому из m.bodies
  return { body_type: body, body_explicit: Boolean(body_type), allowed_bodies: [...m.bodies], length_m: len, weight_t: w, need_koniki: Boolean(need_koniki) || m.need_koniki, metal: m.code };
}

/** Ставка: сначала региональная (регион погрузки), затем общая по УрФО. */
export function pickCorridor(corridors, { region_code, body_type, length_m }) {
  const same = (c) => c.active !== false && c.body_type === body_type && Math.abs(Number(c.length_m) - length_m) < 1e-9;
  return corridors.find((c) => same(c) && c.region_code === region_code) || corridors.find((c) => same(c) && !c.region_code) || null;
}

const floor100 = (kop) => Math.floor(kop / 10000) * 10000;
const ceil100 = (kop) => Math.ceil(kop / 10000) * 10000;

/**
 * Вилка цены.
 * @returns {{price_min_kop, price_max_kop, recommended_kop, breakdown}}
 */
export function computeFork({ distance_km, corridor, metal, weight_t }) {
  const d = Number(distance_km);
  if (!Number.isFinite(d) || d <= 0) throw Object.assign(new Error('Пробег должен быть больше 0 км'), { statusCode: 400 });
  if (!corridor) throw Object.assign(new Error('Нет ставки в справочнике для этого кузова'), { statusCode: 422 });
  const m = typeof metal === 'string' ? metalByCode(metal) : metal;
  const kT = tonnageCoef(Number(weight_t));
  const k = m.coef * kT;
  const rawMin = Math.round(d * corridor.rate_min_kop_per_km * k);
  const rawMax = Math.round(d * corridor.rate_max_kop_per_km * k);
  const minOrderMax = Math.round(corridor.min_order_kop * 1.25);
  const minApplied = rawMin < corridor.min_order_kop;
  let price_min_kop = floor100(Math.max(rawMin, corridor.min_order_kop));
  let price_max_kop = ceil100(Math.max(rawMax, minOrderMax));
  if (price_max_kop <= price_min_kop) price_max_kop = price_min_kop + 10000;
  const recommended_kop = Math.round((price_min_kop + price_max_kop) / 2 / 10000) * 10000;
  return {
    price_min_kop,
    price_max_kop,
    recommended_kop,
    breakdown: {
      distance_km: d,
      rate_min_kop_per_km: corridor.rate_min_kop_per_km,
      rate_max_kop_per_km: corridor.rate_max_kop_per_km,
      metal_coef: m.coef,
      tonnage_coef: kT,
      min_order_kop: corridor.min_order_kop,
      min_order_applied: minApplied,
      corridor_region: corridor.region_code || null,
    },
  };
}
