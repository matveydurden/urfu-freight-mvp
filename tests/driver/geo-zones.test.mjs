import test from 'node:test';
import assert from 'node:assert/strict';
import { haversineMeters, destinationPoint, boundingBox } from '../../src/modules/driver/lib/geo.mjs';
import { classifyPoint, computeVisits, zoneDwell, diffZoneState } from '../../src/modules/driver/lib/zones.mjs';

const EKB = { lat: 56.8389, lon: 60.6057 };
const zone = { kind: 'loading', lat: EKB.lat, lon: EKB.lon, radiusM: 300 };
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 5, 6, 0);
const at = (distM, minutes, bearing = 90) => ({ ...destinationPoint(EKB.lat, EKB.lon, distM, bearing), ts: T0 + minutes * MIN, accuracy: 10 });

test('haversine: Екатеринбург — Челябинск ≈ 190 км', () => {
  const d = haversineMeters(56.8389, 60.6057, 55.1644, 61.4368);
  assert.ok(d > 185_000 && d < 200_000, `получили ${d}`);
});

test('destinationPoint и haversine согласованы до сантиметров', () => {
  for (const dist of [10, 299.5, 300, 300.5, 5000]) {
    const p = destinationPoint(EKB.lat, EKB.lon, dist, 37);
    assert.ok(Math.abs(haversineMeters(EKB.lat, EKB.lon, p.lat, p.lon) - dist) < 0.01);
  }
});

test('boundingBox содержит круг', () => {
  const bb = boundingBox(EKB.lat, EKB.lon, 300);
  for (const br of [0, 90, 180, 270, 45]) {
    const p = destinationPoint(EKB.lat, EKB.lon, 299, br);
    assert.ok(p.lat >= bb.minLat && p.lat <= bb.maxLat && p.lon >= bb.minLon && p.lon <= bb.maxLon);
  }
});

test('границы круга: ровно радиус — внутри, чуть дальше — полоса гистерезиса, дальше r+h — снаружи', () => {
  assert.equal(classifyPoint(at(0, 0), zone), 'in');
  assert.equal(classifyPoint(at(299.9, 0), zone), 'in');
  assert.equal(classifyPoint(at(300.1, 0), zone), 'edge');
  assert.equal(classifyPoint(at(349.9, 0), zone), 'edge');
  assert.equal(classifyPoint(at(350.1, 0), zone), 'out');
});

test('вход и выход: время входа — первая точка внутри, выхода — первая точка за гистерезисом', () => {
  const track = [at(2000, 0), at(800, 10), at(250, 20), at(50, 30), at(100, 200), at(320, 290), at(340, 295), at(400, 300), at(3000, 320)];
  const visits = computeVisits(track, zone, { maxGapMs: Infinity }); // здесь проверяем только геометрию
  assert.equal(visits.length, 1);
  assert.equal(visits[0].enteredAt, T0 + 20 * MIN);
  assert.equal(visits[0].exitedAt, T0 + 300 * MIN); // точки 320/340 м в полосе — ещё «внутри»
});

test('дребезг на границе не плодит визиты', () => {
  const track = [at(1000, 0), at(290, 5), at(310, 6), at(295, 7), at(330, 8), at(280, 9), at(345, 10), at(100, 11)];
  const visits = computeVisits(track, zone);
  assert.equal(visits.length, 1);
  assert.equal(visits[0].exitedAt, null);
});

test('короткий выезд (< 10 мин) склеивается, длинный — нет', () => {
  const NG = { maxGapMs: Infinity };
  const short = [at(100, 0), at(1000, 60), at(100, 65), at(1000, 120)];
  assert.equal(computeVisits(short, zone, NG).length, 1);
  assert.equal(computeVisits(short, zone, NG)[0].enteredAt, T0);
  assert.equal(computeVisits(short, zone, NG)[0].exitedAt, T0 + 120 * MIN);
  const long = [at(100, 0), at(1000, 60), at(100, 90), at(1000, 120)];
  assert.equal(computeVisits(long, zone, NG).length, 2);
});

test('порядок прихода точек не важен (офлайн-пачка вперемешку)', () => {
  const track = [at(2000, 0), at(100, 10), at(100, 100), at(1000, 400), at(100, 500), at(2000, 560)];
  const shuffled = [track[3], track[0], track[5], track[1], track[4], track[2]];
  assert.deepEqual(computeVisits(shuffled, zone), computeVisits(track, zone));
});

test('точки с плохой точностью игнорируются', () => {
  const bad = { ...at(10, 5), accuracy: 900 };
  assert.equal(computeVisits([at(2000, 0), bad, at(2000, 10)], zone).length, 0);
});

test('zoneDwell: открытый визит считается до now, closedMinutes — только закрытые', () => {
  const track = [at(1000, 0), at(100, 10), at(100, 100)];
  const d = zoneDwell(track, zone, T0 + 130 * MIN);
  assert.equal(d.inside, true);
  assert.equal(d.totalMinutes, 120);
  assert.equal(d.closedMinutes, 0);
  const closed = zoneDwell([...track, at(1000, 310)], zone, T0 + 999 * MIN, { maxGapMs: Infinity });
  assert.equal(closed.inside, false);
  assert.equal(closed.closedMinutes, 300);
});

test('diffZoneState видит вход и выход внутри одной офлайн-пачки', () => {
  const before = zoneDwell([at(3000, 0)], zone, T0);
  const after = zoneDwell([at(3000, 0), at(100, 10), at(100, 50), at(2000, 60)], zone, T0 + 70 * MIN);
  assert.deepEqual(diffZoneState(before, after).map((e) => e.type), ['enter', 'exit']);
  assert.deepEqual(diffZoneState(after, after), []);
});

const every = (fromMin, toMin, step, dist) => { const r = []; for (let m = fromMin; m <= toMin; m += step) r.push(at(dist, m, m * 13)); return r; };

test('разрыв трека: телефон уснул в зоне, следующая точка через 3 ч уже с трассы — оплачивается до последней точки внутри', () => {
  const track = [at(2000, 0), ...every(10, 60, 5, 100), at(20000, 240)];
  const v = computeVisits(track, zone);
  assert.equal(v.length, 1);
  assert.equal(v[0].exitedAt, T0 + 60 * MIN);
  assert.equal(v[0].gap, true);
});

test('разрыв трека: если в разрыв попал статус «В пути», выход — время статуса', () => {
  const track = [at(2000, 0), ...every(10, 60, 5, 100), at(20000, 240)];
  const v = computeVisits(track, zone, { closeAt: T0 + 95 * MIN });
  assert.equal(v[0].exitedAt, T0 + 95 * MIN);
});

test('разрыв меньше порога не трогается (обычная плотность точек)', () => {
  const track = [at(2000, 0), ...every(10, 60, 5, 100), at(3000, 80)];
  assert.equal(computeVisits(track, zone)[0].exitedAt, T0 + 80 * MIN);
});

test('открытый визит закрывается статусом «Выгружен», если точек в зоне давно нет (приложение закрыли)', () => {
  const track = [at(2000, 0), ...every(10, 200, 10, 100)]; // выхода нет
  const now = T0 + 400 * MIN;
  const open = computeVisits(track, zone, { nowMs: now });
  assert.equal(open[0].exitedAt, null, 'без статуса визит открыт');
  const byStatus = computeVisits(track, zone, { nowMs: now, closeAt: T0 + 180 * MIN });
  assert.equal(byStatus[0].exitedAt, T0 + 200 * MIN, 'выход = max(статус, последняя точка внутри)');
  assert.equal(byStatus[0].byStatus, true);
  // точки в зоне свежие — водитель ещё стоит, не закрываем, даже если статус уже «Выгружен»
  const fresh = computeVisits(track, zone, { nowMs: T0 + 210 * MIN, closeAt: T0 + 180 * MIN });
  assert.equal(fresh[0].exitedAt, null);
});
