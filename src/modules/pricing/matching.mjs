// Подбор водителя под заявку: жёсткие фильтры (кузов, длина, тоннаж, коники, регион) и ранжирование
// по региону, соответствию машины, рейтингу и проверкам. Вход — только перевозчики из каталога
// (onb_catalog_carriers: opt-in согласие + модерация), отбор по 152-ФЗ делается до этой функции.

export const WEIGHTS = { region: 30, fit: 20, rating: 25, checks: 20, experience: 5 };

/** Подходит ли машина под требования заявки. @returns {string|null} причина отказа или null */
export function vehicleMismatch(v, req) {
  if (v.verification_status === 'rejected') return 'машина не прошла проверку';
  if (req.body_type && v.body_type !== req.body_type) return 'другой тип кузова';
  if (req.allowed_bodies && !req.allowed_bodies.includes(v.body_type)) return 'кузов не подходит для металла';
  if (Number(v.length_m) < Number(req.length_m)) return `кузов короче ${req.length_m} м`;
  if (Number(v.capacity_t) < Number(req.weight_t)) return `грузоподъёмность меньше ${req.weight_t} т`;
  if (req.need_koniki && !v.has_koniki) return 'нет коников';
  return null;
}

function regionScore(carrier, v, req) {
  if (!req.from_region) return 15; // регион погрузки неизвестен (город вне справочника) — не фильтруем
  const serves = (v.regions || []).includes(req.from_region);
  const home = carrier.region_code === req.from_region;
  if (!serves && !home) return null;
  let s = home ? 25 : 20;
  if ((v.regions || []).includes(req.to_region) || carrier.region_code === req.to_region) s += 3;
  if (carrier.city && req.from_city_name && carrier.city === req.from_city_name) s += 2;
  return Math.min(WEIGHTS.region, s);
}

function fitScore(v, req) {
  const exact = Math.abs(Number(v.length_m) - Number(req.length_m)) < 1e-9;
  const util = Number(req.weight_t) / Number(v.capacity_t);
  return (exact ? 15 : 8) + (util >= 0.7 ? 5 : util >= 0.4 ? 3 : 1);
}

function ratingScore(rating) {
  if (rating === null || rating === undefined) return Math.round(WEIGHTS.rating * 0.5);
  const r = Math.max(0, Math.min(5, Number(rating)));
  return Math.round((r / 5) * WEIGHTS.rating * 10) / 10;
}

function checksScore(carrier, v) {
  let s = carrier.kyc_status === 'passed' ? 10 : carrier.kyc_status === 'manual_review' ? 4 : 0;
  if (v.sts_photo_key && v.verification_status === 'verified') s += 10;
  else if (v.sts_photo_key) s += 6;
  return s;
}

/**
 * @param req {{from_region, to_region, from_city_name?, body_type?, allowed_bodies?, length_m, weight_t, need_koniki}}
 * @param carriers [{org_id, name, region_code, city, rating, trips_done, kyc_status, tax_regime, vehicles:[…]}]
 * @returns [{org_id, name, vehicle, score, parts, reasons}] по убыванию score
 */
export function rankCarriers(req, carriers) {
  const out = [];
  for (const c of carriers) {
    let best = null;
    for (const v of c.vehicles || []) {
      if (vehicleMismatch(v, req)) continue;
      const region = regionScore(c, v, req);
      if (region === null) continue;
      const parts = {
        region,
        fit: fitScore(v, req),
        rating: ratingScore(c.rating),
        checks: checksScore(c, v),
        experience: Math.round((Math.min(Number(c.trips_done || 0), 50) / 50) * WEIGHTS.experience * 10) / 10,
      };
      const score = Math.round(Object.values(parts).reduce((a, b) => a + b, 0) * 10) / 10;
      if (!best || score > best.score) best = { vehicle: v, parts, score };
    }
    if (!best) continue;
    const reasons = [];
    if (c.region_code === req.from_region) reasons.push('базируется в регионе погрузки');
    else reasons.push('работает в регионе погрузки');
    if (Math.abs(Number(best.vehicle.length_m) - Number(req.length_m)) < 1e-9) reasons.push('длина кузова точно под груз');
    if (c.rating !== null && c.rating !== undefined) reasons.push(`рейтинг ${Number(c.rating).toFixed(1)}`);
    if (c.kyc_status === 'passed') reasons.push('ИНН проверен');
    if (best.vehicle.sts_photo_key) reasons.push('СТС загружен');
    out.push({ org_id: c.org_id, name: c.name, region_code: c.region_code, city: c.city, rating: c.rating ?? null, trips_done: c.trips_done || 0, tax_regime: c.tax_regime || null, kyc_status: c.kyc_status, vehicle: best.vehicle, score: best.score, parts: best.parts, reasons });
  }
  return out.sort((a, b) => b.score - a.score || (b.rating ?? 0) - (a.rating ?? 0) || String(a.name).localeCompare(String(b.name), 'ru'));
}

/** Применение фильтров каталога (регион, кузов, длина, тоннаж, коники, металл). */
export function filterCatalog(carriers, f = {}, metal = null) {
  return carriers
    .map((c) => {
      const vehicles = (c.vehicles || []).filter((v) => {
        if (f.region && !(v.regions || []).includes(f.region) && c.region_code !== f.region) return false;
        if (f.body_type && v.body_type !== f.body_type) return false;
        if (f.length_m && Number(v.length_m) < Number(f.length_m)) return false;
        if (f.min_capacity_t && Number(v.capacity_t) < Number(f.min_capacity_t)) return false;
        if (f.koniki && !v.has_koniki) return false;
        if (metal) {
          if (!metal.bodies.includes(v.body_type)) return false;
          if (Number(v.length_m) < metal.min_length_m) return false;
          if (metal.need_koniki && !v.has_koniki) return false;
        }
        return true;
      });
      return { ...c, vehicles };
    })
    .filter((c) => c.vehicles.length > 0);
}
