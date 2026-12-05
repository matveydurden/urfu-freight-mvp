import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createItem, enqueue, pickBatch, markSending, applyResult, classifyResponse, stats, syncState,
  recoverStale, retryNow, prune, backoffMs,
} from '../../public/driver/queue-core.js';

let seq = 0;
const item = (kind, orderId, extra = {}) => createItem({ id: `e${++seq}`, seq, kind, orderId, payload: {}, capturedAt: 1000 + seq, ...extra });

test('enqueue не дублирует один client_event_id', () => {
  const a = item('gps', 'o1');
  let q = enqueue([], a);
  q = enqueue(q, { ...a });
  assert.equal(q.length, 1);
});

test('пачка по порядку seq, лимит по количеству и байтам', () => {
  seq = 0;
  let q = [];
  for (let i = 0; i < 5; i++) q = enqueue(q, item('photo', 'o1', { sizeBytes: 1000 }));
  assert.deepEqual(pickBatch(q, 0, { maxBatchItems: 3 }).map((x) => x.id), ['e1', 'e2', 'e3']);
  assert.deepEqual(pickBatch(q, 0, { maxBatchBytes: 2500 }).map((x) => x.id), ['e1', 'e2']);
  // одиночный элемент больше лимита всё равно уходит (иначе застрянет навсегда)
  assert.equal(pickBatch([item('photo', 'o1', { sizeBytes: 9e9 })], 0).length, 1);
});

test('статусы одного рейса строго последовательны, другие рейсы и фото не блокируются', () => {
  seq = 0;
  let q = [item('status', 'o1'), item('status', 'o1'), item('photo', 'o1'), item('status', 'o2')];
  q = applyResult(q, 'e1', 'retry', 0); // первый статус o1 ждёт повтора
  const ids = pickBatch(q, 1).map((x) => x.id);
  assert.deepEqual(ids, ['e3', 'e4']);
  // пока первый статус в полёте — второй тоже ждёт
  q = markSending(retryNow(q), ['e1'], 1);
  assert.ok(!pickBatch(q, 1).some((x) => x.id === 'e2'));
});

test('отклонённый сервером статус не блокирует следующие', () => {
  seq = 0;
  let q = [item('status', 'o1'), item('status', 'o1')];
  q = applyResult(q, 'e1', 'rejected', 0, { error: 'invalid_transition' });
  assert.deepEqual(pickBatch(q, 0).map((x) => x.id), ['e2']);
  assert.equal(stats(q).rejected, 1);
});

test('классификация ответов', () => {
  assert.equal(classifyResponse(0), 'retry');
  assert.equal(classifyResponse(200, {}), 'ok');
  assert.equal(classifyResponse(200, { result: 'duplicate' }), 'duplicate');
  assert.equal(classifyResponse(200, { result: 'rejected' }), 'rejected');
  assert.equal(classifyResponse(409, { code: 'already_done' }), 'duplicate');
  assert.equal(classifyResponse(409, { code: 'invalid_transition' }), 'rejected');
  assert.equal(classifyResponse(401), 'auth');
  assert.equal(classifyResponse(503), 'retry');
  assert.equal(classifyResponse(429), 'retry');
  assert.equal(classifyResponse(422), 'rejected');
});

test('бэкофф растёт экспоненциально и упирается в максимум', () => {
  assert.equal(backoffMs(1), 2000);
  assert.equal(backoffMs(2), 4000);
  assert.equal(backoffMs(30), 300000);
  assert.equal(backoffMs(1, {}, () => 0), 1600);
  seq = 0;
  let q = applyResult([item('gps', 'o1')], 'e1', 'retry', 10_000);
  assert.equal(q[0].state, 'failed');
  assert.equal(q[0].nextAttemptAt, 12_000);
  assert.equal(pickBatch(q, 11_000).length, 0);
  assert.equal(pickBatch(q, 12_000).length, 1);
  assert.equal(pickBatch(retryNow(q), 11_000).length, 1, 'online-событие сбрасывает ожидание');
});

test('401 не тратит попытки и не теряет событие; дубль — это успех', () => {
  seq = 0;
  let q = [item('status', 'o1'), item('photo', 'o1')];
  q = applyResult(q, 'e1', 'auth', 0);
  assert.equal(q[0].state, 'pending');
  assert.equal(q[0].attempts, 0);
  q = applyResult(q, 'e2', 'duplicate', 5);
  assert.equal(q[1].state, 'done');
});

test('зависшие в sending возвращаются, старые done чистятся', () => {
  seq = 0;
  let q = markSending([item('gps', 'o1')], ['e1'], 0);
  assert.equal(recoverStale(q, 30_000)[0].state, 'sending');
  assert.equal(recoverStale(q, 61_000)[0].state, 'pending');
  q = applyResult(q, 'e1', 'ok', 0);
  assert.equal(prune(q, 1000).length, 1);
  assert.equal(prune(q, 25 * 3600 * 1000).length, 0);
});

test('индикатор: «в очереди N» и состояния синхронизации', () => {
  seq = 0;
  let q = [item('photo', 'o1', { sizeBytes: 100 }), item('gps', 'o1'), item('status', 'o1')];
  const s = stats(q);
  assert.equal(s.queued, 3);
  assert.equal(s.photos, 1);
  assert.equal(syncState(s, { online: false }), 'offline');
  assert.equal(syncState(s, { online: true }), 'queued');
  assert.equal(syncState(s, { online: true, syncing: true }), 'syncing');
  for (const x of q) q = applyResult(q, x.id, 'ok', 0);
  assert.equal(syncState(stats(q), { online: true }), 'synced');
  assert.equal(syncState(stats(q), { online: true, authRequired: true }), 'auth');
});

test('capturedAt сохраняется неизменным при повторах (таймстемп момента съёмки)', () => {
  seq = 0;
  let q = [item('photo', 'o1', { capturedAt: 1234 })];
  q = applyResult(q, 'e1', 'retry', 99999);
  q = applyResult(q, 'e1', 'retry', 199999);
  assert.equal(q[0].capturedAt, 1234);
  assert.equal(q[0].attempts, 2);
});
