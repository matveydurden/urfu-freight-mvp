// Справочник УрФО в миграции 020 не должен разойтись с константами geo.mjs / corridor.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CITIES, REGIONS, ROAD_COEFFICIENTS } from '../../src/modules/pricing/geo.mjs';
import { METALS, DEFAULT_CORRIDORS } from '../../src/modules/pricing/corridor.mjs';

const sql = fs.readFileSync(new URL('../../db/migrations/020_pricing_catalog.sql', import.meta.url), 'utf8');

test('Миграция 020 содержит все регионы, города с координатами, коэффициенты и металлы', () => {
  for (const r of REGIONS) assert.ok(sql.includes(`('${r.code}', '${r.name}'`), r.name);
  for (const c of CITIES) assert.ok(sql.includes(`('${c.id}', '${c.name}', '${c.region}', ${c.lat}, ${c.lon}, ${!!c.center}, ${!!c.seasonal})`), c.name);
  for (const [a, b, k] of ROAD_COEFFICIENTS) { const [x, y] = [a, b].sort(); assert.ok(sql.includes(`('${x}', '${y}', ${k})`), `${a}-${b}`); }
  for (const m of METALS) assert.ok(sql.includes(`('${m.code}', '${m.name}', ${m.min_length_m}, ${m.need_koniki}, ${m.coef}`), m.code);
  for (const c of DEFAULT_CORRIDORS) assert.ok(sql.includes(`'${c.body_type}', ${c.length_m}::numeric, ${c.rate_min_kop_per_km}::bigint, ${c.rate_max_kop_per_km}::bigint, ${c.min_order_kop}::bigint`), `${c.region_code}/${c.body_type}/${c.length_m}`);
});
