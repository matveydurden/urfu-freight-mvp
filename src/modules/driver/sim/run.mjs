#!/usr/bin/env node
// Симулятор поездки против живого сервера: ведёт себя как телефон водителя.
//   node src/modules/driver/sim/run.mjs --base http://127.0.0.1:3106 --order <uuid> [--login <userId>] [--loading 300] [--unloading 150]
//   node src/modules/driver/sim/run.mjs --json > track.json       — только сгенерировать трек (без сервера)
// Точки «в зоне без связи» копятся в буфере и уходят одной пачкой после восстановления;
// эту пачку симулятор отправляет ДВАЖДЫ — второй ответ должен быть целиком duplicate (идемпотентность).
import { generateTrip } from './trip-sim.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => {
  if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return acc;
}, []));

const trip = generateTrip({
  loadingDwellMin: Number(args.loading ?? 300),
  unloadingDwellMin: Number(args.unloading ?? 150),
  seed: Number(args.seed ?? 42),
  ...(args.fromLat ? { from: { lat: Number(args.fromLat), lon: Number(args.fromLon) } } : {}),
  ...(args.toLat ? { to: { lat: Number(args.toLat), lon: Number(args.toLon) } } : {}),
});

if (args.json || !args.base) {
  process.stdout.write(JSON.stringify(trip, null, 2) + '\n');
  process.exit(0);
}

const base = String(args.base).replace(/\/$/, '');
async function api(method, path, body, token) {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${data.error || ''}`);
  return data;
}

const login = await api('POST', '/api/auth/demo-login', args.login ? { userId: args.login } : { role: 'carrier' });
const token = login.token;
let orderId = args.order;
if (!orderId) {
  const { orders } = await api('GET', '/api/driver/orders', null, token);
  orderId = orders[0]?.id;
  if (!orderId) throw new Error('Нет рейсов у водителя — укажите --order');
}
const { order } = await api('GET', `/api/driver/orders/${orderId}`, null, token);
// трек строится по координатам рейса
const t2 = generateTrip({
  from: { lat: Number(order.from.lat), lon: Number(order.from.lon) },
  to: { lat: Number(order.to.lat), lon: Number(order.to.lon) },
  radiusM: order.geofenceRadiusM,
  loadingDwellMin: Number(args.loading ?? 300),
  unloadingDwellMin: Number(args.unloading ?? 150),
  seed: Number(args.seed ?? 42),
  endAt: Date.now() - 60_000,
});

const send = (points) => api('POST', '/api/driver/sync', { items: [{ id: points[0].id, kind: 'gps', orderId, capturedAt: points[0].ts, payload: { points } }] }, token);
let buffer = [];
let sent = 0;
for (const p of t2.points) {
  if (p.offline) { buffer.push(p); continue; }
  if (buffer.length) {
    const r1 = await send(buffer);
    const r2 = await send(buffer);
    console.log(`связь восстановлена: доотправлено ${buffer.length} точек → ${r1.results[0].result}; повтор той же пачки → ${r2.results[0].result}`);
    sent += buffer.length;
    buffer = [];
  }
  await send([p]);
  sent += 1;
}
const fin = await api('GET', `/api/driver/orders/${orderId}/downtime`, null, token);
console.log(JSON.stringify({ orderId, sent, summary: t2.summary, downtime: fin.downtime }, null, 2));
