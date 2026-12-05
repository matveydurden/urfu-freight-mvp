// Сервис pricing: справочники УрФО, расчёт вилки, каталог перевозчиков (только из onb_catalog_carriers),
// подбор и выбор водителя, хук ядра beforeCreate для заявок.
import { CITIES, REGIONS, ROAD_COEFFICIENTS } from './geo.mjs';
import { METALS, metalByCode, resolveVehicleSpec, pickCorridor, computeFork } from './corridor.mjs';
import { commissionTable, TARIFFS, getTariff } from './tariffs.mjs';
import { rankCarriers, filterCatalog, vehicleMismatch } from './matching.mjs';
import { createRouter } from './adapters/route.mjs';

const err = (code, message, extra) => Object.assign(new Error(message), { statusCode: code, extra });
const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/ё/g, 'е');

export function createPricingService(ctx) {
  const { db, config, events, log, orders } = ctx;
  let dict = null;

  /** Справочники из БД (миграция 020) с откатом на константы. */
  async function dicts() {
    if (dict) return dict;
    try {
      const [regions, cities, coefs, metals] = await Promise.all([
        db.many('SELECT code, name, center_city AS center FROM pricing_regions ORDER BY sort'),
        db.many('SELECT id, name, region, lat, lon, is_center AS center, seasonal FROM pricing_cities ORDER BY region, is_center DESC, name'),
        db.many('SELECT region_a, region_b, coef FROM pricing_road_coefficients'),
        db.many('SELECT code, name, min_length_m, need_koniki, coef, bodies FROM pricing_metals ORDER BY sort'),
      ]);
      dict = { regions, cities, road: coefs.map((r) => [r.region_a, r.region_b, Number(r.coef)]), metals };
    } catch (e) {
      log?.warn?.(`pricing: справочники из БД недоступны (${e.message}) — константы`);
      dict = { regions: REGIONS, cities: CITIES, road: ROAD_COEFFICIENTS, metals: METALS };
    }
    return dict;
  }

  const router = createRouter(config.raw || {}, { log });

  async function findCity(v) {
    if (!v) return null;
    const { cities } = await dicts();
    return cities.find((c) => c.id === v) || cities.find((c) => norm(c.name) === norm(v)) || null;
  }

  /** Код металла по коду или по названию («Арматура А500С» → rebar). */
  async function resolveMetal(v) {
    const { metals } = await dicts();
    const n = norm(v);
    const byCode = metals.find((m) => m.code === v);
    if (byCode) return byCode.code;
    const byName = metals.find((m) => n.startsWith(norm(m.name).split(/[\s(,]/)[0]));
    return byName ? byName.code : null;
  }

  async function corridors() {
    return db.many('SELECT * FROM price_corridors WHERE active ORDER BY region_code NULLS FIRST, body_type, length_m');
  }

  /** Перевозчики каталога (152-ФЗ: только onb_catalog_carriers) с проверенными машинами. */
  async function catalogCarriers() {
    const rows = await db.many(`
      SELECT c.org_id, coalesce(c.short_name, c.name) AS name, c.legal_form, c.region_code, c.city, c.tax_regime, c.kyc_status, c.rating,
             (SELECT count(*) FROM orders o WHERE o.carrier_org_id = c.org_id AND o.status = 'paid')::int AS trips_done,
             v.id AS vehicle_id, v.body_type, v.length_m, v.capacity_t, v.has_koniki, v.regions, v.verification_status, v.sts_photo_key,
             coalesce(v.driver_user_id, (SELECT u.id FROM users u WHERE u.org_id = c.org_id AND u.role = 'carrier' AND u.status = 'active' ORDER BY u.created_at LIMIT 1)) AS driver_user_id
        FROM onb_catalog_carriers c
        JOIN vehicles v ON v.org_id = c.org_id AND v.verification_status = 'verified'
       ORDER BY c.org_id, v.created_at`);
    const by = new Map();
    for (const r of rows) {
      if (!by.has(r.org_id)) {
        by.set(r.org_id, { org_id: r.org_id, name: r.name, legal_form: r.legal_form, region_code: r.region_code, city: r.city, tax_regime: r.tax_regime, kyc_status: r.kyc_status, rating: r.rating === null ? null : Number(r.rating), trips_done: r.trips_done, vehicles: [] });
      }
      if (!r.driver_user_id) continue; // без активного пользователя-водителя выбрать нельзя
      by.get(r.org_id).vehicles.push({ id: r.vehicle_id, body_type: r.body_type, length_m: Number(r.length_m), capacity_t: Number(r.capacity_t), has_koniki: r.has_koniki, regions: r.regions || [], verification_status: r.verification_status, sts_photo_key: r.sts_photo_key ? 'yes' : null, driver_user_id: r.driver_user_id });
    }
    return [...by.values()].filter((c) => c.vehicles.length);
  }

  /** Маршрут + требования к машине + вилка. input: { from_city, to_city, metal, weight_t, body_type?, length_m?, need_koniki?, tariff? } */
  async function quote(input) {
    const from = await findCity(input.from_city ?? input.fromCity);
    const to = await findCity(input.to_city ?? input.toCity);
    if (!from || !to) throw err(400, 'Выберите города погрузки и выгрузки из справочника УрФО');
    const { metals, road } = await dicts();
    const metal = metals.find((m) => m.code === (input.metal ?? input.metal_type)) || metalByCode(input.metal ?? input.metal_type);
    const spec = resolveVehicleSpec({ metal: { ...metal, min_length_m: Number(metal.min_length_m), coef: Number(metal.coef) }, weight_t: input.weight_t ?? input.cargo_weight_t, body_type: input.body_type || undefined, length_m: input.length_m || undefined, need_koniki: input.need_koniki });
    const route = await router.distance(from, to, road);
    const corridor = pickCorridor(await corridors(), { region_code: from.region, body_type: spec.body_type, length_m: spec.length_m });
    if (!corridor) throw err(422, `Нет ставки в справочнике для кузова ${spec.body_type} ${spec.length_m} м — обратитесь к администратору`);
    const fork = computeFork({ distance_km: route.distance_km, corridor, metal: { ...metal, coef: Number(metal.coef) }, weight_t: spec.weight_t });
    const tariff = input.tariff && TARIFFS[input.tariff] ? input.tariff : null;
    return {
      from: { id: from.id, name: from.name, region: from.region, lat: from.lat, lon: from.lon },
      to: { id: to.id, name: to.name, region: to.region, lat: to.lat, lon: to.lon },
      route,
      metal: { code: metal.code, name: metal.name },
      spec,
      corridor: { id: corridor.id, region_code: corridor.region_code, body_type: corridor.body_type, length_m: Number(corridor.length_m), downtime_rate_kop_per_hour: corridor.downtime_rate_kop_per_hour },
      ...fork,
      tariffs: {
        min: commissionTable(fork.price_min_kop),
        recommended: commissionTable(fork.recommended_kop),
        max: commissionTable(fork.price_max_kop),
      },
      tariff,
    };
  }

  function matchReq(q) {
    return { from_region: q.from.region, to_region: q.to.region, from_city_name: q.from.name, body_type: q.spec.body_explicit ? q.spec.body_type : null, allowed_bodies: q.spec.allowed_bodies, length_m: q.spec.length_m, weight_t: q.spec.weight_t, need_koniki: q.spec.need_koniki };
  }

  async function match(input, { limit = 10 } = {}) {
    const q = await quote(input);
    const ranked = rankCarriers(matchReq(q), await catalogCarriers());
    return { quote: q, candidates: ranked.slice(0, limit).map(publicCandidate), total: ranked.length };
  }

  /** Хук ядра: заявка создаётся с вилкой, рассчитанной сервером, и с водителем только из каталога. */
  async function beforeCreate(d, { actor } = {}) {
    if (actor?.org_id) {
      const org = await db.one('SELECT status, kyc_status FROM organizations WHERE id = $1', [actor.org_id]);
      if (org?.status === 'blocked') throw err(403, 'Организация заблокирована');
      if (org?.kyc_status === 'failed') throw err(403, 'Организация не прошла проверку по ИНН — заявки недоступны');
    }
    const meta = typeof d.meta === 'string' ? safeJson(d.meta) : { ...(d.meta || {}) };
    const from = await findCity(d.from_city);
    const to = await findCity(d.to_city);
    let q = null;
    const metalCode = d.metal_type ? await resolveMetal(d.metal_type) : null;
    if (from && to && metalCode && d.cargo_weight_t) {
      try {
        q = await quote({ from_city: from.id, to_city: to.id, metal: metalCode, weight_t: d.cargo_weight_t, body_type: d.body_type, length_m: d.length_m, need_koniki: d.need_koniki });
      } catch (e) {
        // заявки других модулей/сценариев с нестандартными параметрами не блокируем — только без вилки
        if (!e.statusCode || e.statusCode >= 500) throw e;
        meta.pricing_skipped = e.message;
      }
    } else if (d.metal_type && !metalCode) meta.pricing_skipped = `Металл «${String(d.metal_type).slice(0, 60)}» не из справочника — вилка не рассчитана`;
    if (q) {
      d.body_type = q.spec.body_explicit ? q.spec.body_type : null;
      d.length_m = q.spec.length_m;
      d.need_koniki = q.spec.need_koniki;
      d.cargo_weight_t = q.spec.weight_t;
      d.distance_km ??= q.route.distance_km;
      d.route_provider ??= q.route.provider;
      if (d.price_min_kop == null && d.price_max_kop == null) { d.price_min_kop = q.price_min_kop; d.price_max_kop = q.price_max_kop; }
      if (!d.freight_kop) d.freight_kop = q.recommended_kop;
      if (d.downtime_rate_kop_per_hour == null) d.downtime_rate_kop_per_hour = q.corridor.downtime_rate_kop_per_hour;
      meta.pricing = { fork: { min: q.price_min_kop, max: q.price_max_kop, recommended: q.recommended_kop }, breakdown: q.breakdown, corridor_id: q.corridor.id, route: q.route, from_city_id: from.id, to_city_id: to.id, body_explicit: q.spec.body_explicit };
    }
    if (!q && from && to) {
      const route = await router.distance(from, to, (await dicts()).road);
      d.distance_km = d.distance_km ?? route.distance_km;
      d.route_provider = d.route_provider ?? route.provider;
    }
    if (from) { d.from_city = from.name; d.from_region ??= from.region; d.from_lat ??= from.lat; d.from_lon ??= from.lon; }
    if (to) { d.to_city = to.name; d.to_region ??= to.region; d.to_lat ??= to.lat; d.to_lon ??= to.lon; }

    if (d.driver_user_id || d.carrier_org_id) {
      const pick = await resolveCarrier({ driverUserId: d.driver_user_id, carrierOrgId: d.carrier_org_id, vehicleId: d.vehicle_id, q, d });
      d.carrier_org_id = pick.org_id;
      d.driver_user_id = pick.vehicle.driver_user_id;
      d.vehicle_id = pick.vehicle.id;
      if (q && !q.spec.body_explicit) d.body_type = pick.vehicle.body_type; // кузов не был задан — фиксируем фактический
      meta.match = { score: pick.score, parts: pick.parts, reasons: pick.reasons, selected_at: new Date().toISOString() };
    }
    if (d.draft_started_at && Number.isNaN(new Date(d.draft_started_at).getTime())) delete d.draft_started_at;
    d.meta = meta;
    return d;
  }

  /** Проверка перевозчика: в каталоге (opt-in + модерация), машина подходит под заявку. */
  async function resolveCarrier({ driverUserId, carrierOrgId, vehicleId, q, d }) {
    let orgId = carrierOrgId;
    if (driverUserId) {
      const u = await db.one('SELECT org_id FROM users WHERE id = $1', [driverUserId]);
      if (!u) throw err(422, 'Водитель не найден');
      orgId = u.org_id;
    }
    const carrier = (await catalogCarriers()).find((c) => c.org_id === orgId);
    if (!carrier) throw err(422, 'Перевозчик не в каталоге: нет действующего согласия 152-ФЗ, не пройдена модерация или нет проверенной машины');
    const req = q ? matchReq(q) : { from_region: d.from_region, to_region: d.to_region, body_type: d.body_type, length_m: d.length_m || 0, weight_t: d.cargo_weight_t || 0, need_koniki: !!d.need_koniki };
    let vehicles = carrier.vehicles;
    if (driverUserId) { const own = vehicles.filter((v) => v.driver_user_id === driverUserId); if (own.length) vehicles = own; }
    if (vehicleId) {
      const v = carrier.vehicles.find((x) => x.id === vehicleId);
      if (!v) throw err(422, 'Машина не принадлежит перевозчику или не проверена');
      const why = vehicleMismatch(v, req);
      if (why) throw err(422, `Машина не подходит под заявку: ${why}`);
      vehicles = [v];
    }
    const [ranked] = rankCarriers(req, [{ ...carrier, vehicles }]);
    if (!ranked) {
      const why = carrier.vehicles.map((v) => vehicleMismatch(v, req)).filter(Boolean)[0] || 'не работает в регионе погрузки';
      throw err(422, `Перевозчик не подходит под заявку: ${why}`);
    }
    return ranked;
  }

  async function candidatesForOrder(order, { limit = 10 } = {}) {
    const meta = order.meta || {};
    const q = await quote({ from_city: meta.pricing?.from_city_id || order.from_city, to_city: meta.pricing?.to_city_id || order.to_city, metal: (await resolveMetal(order.metal_type)) || order.metal_type, weight_t: order.cargo_weight_t, body_type: meta.pricing?.body_explicit === false ? undefined : order.body_type, length_m: order.length_m, need_koniki: order.need_koniki });
    const ranked = rankCarriers(matchReq(q), await catalogCarriers());
    return { candidates: ranked.slice(0, limit).map(publicCandidate), total: ranked.length, quote: q };
  }

  /** Заказчик меняет/выбирает водителя по уже созданной заявке (до резерва денег). */
  async function selectForOrder(order, { driver_user_id, carrier_org_id, vehicle_id }, actor) {
    if (order.status !== 'created') throw err(409, 'Водителя можно сменить только до резерва денег (статус «Создана»)');
    const meta = order.meta || {};
    const q = order.metal_type && order.cargo_weight_t ? await quote({ from_city: meta.pricing?.from_city_id || order.from_city, to_city: meta.pricing?.to_city_id || order.to_city, metal: (await resolveMetal(order.metal_type)) || order.metal_type, weight_t: order.cargo_weight_t, body_type: meta.pricing?.body_explicit === false ? undefined : order.body_type, length_m: order.length_m, need_koniki: order.need_koniki }) : null;
    const pick = await resolveCarrier({ driverUserId: driver_user_id, carrierOrgId: carrier_org_id, vehicleId: vehicle_id, q, d: order });
    const updated = await orders.patch(order.id, {
      carrier_org_id: pick.org_id, driver_user_id: pick.vehicle.driver_user_id, vehicle_id: pick.vehicle.id,
      meta: { ...meta, match: { score: pick.score, parts: pick.parts, reasons: pick.reasons, selected_at: new Date().toISOString(), by: actor.id } },
    });
    await events.emit('order.carrier_selected', { orderId: order.id, carrierOrgId: pick.org_id, driverUserId: pick.vehicle.driver_user_id, vehicleId: pick.vehicle.id, actor: { id: actor.id, role: actor.role } });
    return updated;
  }

  async function catalog(filters = {}) {
    const { metals } = await dicts();
    const metal = filters.metal ? metals.find((m) => m.code === filters.metal) : null;
    if (filters.metal && !metal) throw err(400, 'Неизвестный тип металла');
    const f = {
      region: filters.region || null,
      body_type: filters.body_type || null,
      length_m: filters.length_m ? Number(filters.length_m) : null,
      min_capacity_t: filters.min_capacity_t ? Number(filters.min_capacity_t) : null,
      koniki: filters.koniki === '1' || filters.koniki === 'true',
    };
    const list = filterCatalog(await catalogCarriers(), f, metal ? { ...metal, min_length_m: Number(metal.min_length_m) } : null);
    return list
      .sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || a.name.localeCompare(b.name, 'ru'))
      .map((c) => ({ ...c, vehicles: c.vehicles.map(publicVehicle) }));
  }

  async function updateCorridor(id, input, actor) {
    const cur = await db.one('SELECT * FROM price_corridors WHERE id = $1', [id]);
    if (!cur) throw err(404, 'Ставка не найдена');
    const rub = (v, d) => (v === undefined || v === null || v === '' ? d : Math.round(Number(v) * 100));
    const min = rub(input.rate_min_rub_per_km, cur.rate_min_kop_per_km);
    const max = rub(input.rate_max_rub_per_km, cur.rate_max_kop_per_km);
    const minOrder = rub(input.min_order_rub, cur.min_order_kop);
    const dt = rub(input.downtime_rate_rub_per_hour, cur.downtime_rate_kop_per_hour);
    if (![min, max, minOrder, dt].every((x) => Number.isInteger(x) && x >= 0) || min <= 0) throw err(400, 'Ставки — положительные числа');
    if (max < min) throw err(400, 'Максимальная ставка не может быть меньше минимальной');
    const row = await db.one(`UPDATE price_corridors SET rate_min_kop_per_km=$2, rate_max_kop_per_km=$3, min_order_kop=$4, downtime_rate_kop_per_hour=$5, updated_by=$6, updated_at=now() WHERE id=$1 RETURNING *`,
      [id, min, max, minOrder, dt, actor.id]);
    await db.query(`INSERT INTO audit_log(actor_id, actor_role, action, entity, entity_id, meta) VALUES ($1,$2,'pricing.corridor_updated','price_corridors',$3,$4)`,
      [actor.id, actor.role, id, JSON.stringify({ before: { min: cur.rate_min_kop_per_km, max: cur.rate_max_kop_per_km, min_order: cur.min_order_kop }, after: { min, max, min_order: minOrder } })]);
    return row;
  }

  async function createCorridor(input, actor) {
    const body = String(input.body_type || '');
    const len = Number(input.length_m);
    if (!['shalanda', 'tent_top', 'tent', 'bort'].includes(body) || ![6, 12, 13.6].includes(len)) throw err(400, 'Кузов и длина из справочника');
    const region = input.region_code || null;
    const ex = await db.one(`SELECT id FROM price_corridors WHERE coalesce(region_code,'*') = coalesce($1,'*') AND body_type=$2 AND length_m=$3 AND active`, [region, body, len]);
    if (ex) throw err(409, 'Такая ставка уже есть — отредактируйте её');
    const row = await db.one(`INSERT INTO price_corridors(region_code, body_type, length_m, rate_min_kop_per_km, rate_max_kop_per_km, min_order_kop, updated_by) VALUES ($1,$2,$3,1,1,0,$4) RETURNING id`, [region, body, len, actor.id]);
    return updateCorridor(row.id, input, actor);
  }

  /** Метрика критерия приёмки №1: время от начала заполнения до создания заявки с водителем. */
  async function timeToOrder({ days = 30 } = {}) {
    const r = await db.one(`
      SELECT count(*)::int AS orders,
             count(*) FILTER (WHERE created_at - draft_started_at <= interval '5 minutes')::int AS within_5min,
             round(avg(extract(epoch FROM created_at - draft_started_at)))::int AS avg_seconds,
             round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM created_at - draft_started_at)))::int AS median_seconds
        FROM orders WHERE draft_started_at IS NOT NULL AND driver_user_id IS NOT NULL AND sandbox IS NULL
         AND created_at > now() - ($1 || ' days')::interval`, [String(days)]);
    return { ...r, share_within_5min: r.orders ? Math.round((r.within_5min / r.orders) * 1000) / 10 : null };
  }

  return { dicts, findCity, corridors, catalogCarriers, quote, match, beforeCreate, candidatesForOrder, selectForOrder, catalog, updateCorridor, createCorridor, timeToOrder, router, getTariff };
}

function safeJson(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }

function publicVehicle(v) {
  return { id: v.id, body_type: v.body_type, length_m: v.length_m, capacity_t: v.capacity_t, has_koniki: v.has_koniki, regions: v.regions, sts_uploaded: !!v.sts_photo_key, driver_user_id: v.driver_user_id };
}

function publicCandidate(c) {
  return { ...c, vehicle: publicVehicle(c.vehicle) };
}
