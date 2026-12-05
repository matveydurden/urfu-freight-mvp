// Подписчик событий ядра: из payload с ПДн в реестр попадают только разрешённые поля;
// авто-авторизация выдаёт payment.authorized ровно один раз.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mapEventToRecords, normalizeStatus, normalizeDocType } from '../../src/modules/dlt/subscriber.mjs';
import { createDltService } from '../../src/modules/dlt/service.mjs';
import { createLocalLedger } from '../../src/modules/dlt/adapters/ledger.mjs';
import { createCoreFacade } from '../../src/modules/dlt/core-facade.mjs';
import { scanForPii, DltValidationError } from '../../src/modules/dlt/record-schema.mjs';

const ORDER = '3f2b8c1e-7a4d-4e9b-9c2a-1d5e6f7a8b9c';
const H = { etrn: 'a'.repeat(64), upd: 'b'.repeat(64), weigh: 'c'.repeat(64) };

// Строка orders ядра — с ПДн/чувствительными полями, которые НЕ должны попасть в реестр.
function orderRow(over = {}) {
  return {
    id: ORDER, number: 'РК-2026-001001', from_city: 'Екатеринбург', from_address: 'ул. Малышева, 51', to_address: 'пр. Ленина, 10',
    driver_user_id: '11111111-1111-4111-8111-111111111111', freight_kop: 8_000_000, downtime_norm_minutes: 240,
    downtime_rate_kop_per_hour: 120_000, penalty_kop: 0, loading_downtime_minutes: 0, unloading_downtime_minutes: 0,
    downtime_billable_minutes: 0, loaded_at: null, unloaded_at: null, status_changed_at: new Date('2026-12-05T08:00:00Z'),
    created_at: new Date('2026-12-05T07:00:00Z'), meta: { driverPhone: '+79123456789', driverName: 'Сафонов Илья Петрович' },
    ...over,
  };
}

function mockBus() {
  const handlers = new Map();
  const emitted = [];
  return {
    emitted,
    on(type, fn) {
      if (!handlers.has(type)) handlers.set(type, []);
      handlers.get(type).push(fn);
    },
    async emit(type, payload) {
      emitted.push({ type, payload });
      for (const fn of handlers.get(type) || []) await fn(payload, type); // сигнатура шины ядра
    },
  };
}

test('нормализация статусов и типов документов (коды ядра, русские подписи, синонимы)', () => {
  assert.equal(normalizeStatus('unloaded'), 'unloaded');
  assert.equal(normalizeStatus('Выгружен'), 'unloaded');
  assert.equal(normalizeStatus('Водитель назначен'), 'assigned');
  assert.equal(normalizeStatus('disputed'), 'dispute');
  assert.equal(normalizeStatus('что-то'), null);
  assert.equal(normalizeDocType('weigh_photo'), 'weight_photo');
  assert.equal(normalizeDocType('ЭТрН'), 'etrn');
  assert.equal(normalizeDocType('УПД'), 'upd');
  assert.equal(normalizeDocType('contract'), null);
});

test('mapEventToRecords: из payload ядра с ПДн извлекаются только разрешённые поля', () => {
  const payloads = [
    ['order.created', { orderId: ORDER, order: orderRow(), actor: { id: 'u1', role: 'customer' } }],
    ['order.status_changed', { orderId: ORDER, order: orderRow({ loaded_at: new Date('2026-12-05T09:00:00Z') }), from: 'loading', to: 'in_transit', reason: 'Иванов И.И. позвонил +79120000000' }],
    ['document.signed', { orderId: ORDER, document: { id: 'd1', kind: 'etrn', sha256: H.etrn, title: 'ЭТрН водитель Сафонов' }, signer: { full_name: 'Сафонов И.П.', inn: '660000000000' } }],
    ['telemetry.added', { orderId: ORDER, type: 'photo', sha256: H.weigh, payload: { photo_kind: 'weigh_photo', plate: 'А123ВС66' }, lat: 56.8, lon: 60.6, captured_at: '2026-12-05T09:30:00Z' }],
    ['demurrage.accrued', { orderId: ORDER, dwellMinutes: 330, billableMinutes: 90, amountKop: 180_000, driver: { phone: '+79123456789' } }],
  ];
  const all = [];
  for (const [type, p] of payloads) {
    const recs = mapEventToRecords(type, p, { now: '2026-12-05T10:00:00.000Z' });
    assert.ok(recs.length > 0, type);
    all.push(...recs.map((r) => r.record));
  }
  assert.deepEqual(scanForPii(all), [], 'в записях нет ПДн');
  const kinds = all.map((r) => r.kind);
  // без состояния реестра status_changed тоже несёт условия из строки заказа (на случай пропущенного order.created)
  assert.deepEqual(kinds, ['terms', 'terms', 'loading', 'status', 'document', 'document', 'demurrage']);
  const terms = all[0];
  assert.deepEqual(terms, { kind: 'terms', order_id: ORDER, at: '2026-12-05T07:00:00.000Z', source_event: 'order.created', freight_kop: 8_000_000, demurrage_rate_kop_per_hour: 120_000, free_minutes: 240, penalty_kop: 0 });
  assert.equal(all[2].loaded_at, '2026-12-05T09:00:00.000Z');
  assert.equal(all[4].doc_type, 'etrn');
  assert.equal(all[5].doc_type, 'weight_photo');
  assert.equal(all[5].at, '2026-12-05T09:30:00.000Z');
  assert.deepEqual([all[6].demurrage_minutes, all[6].billable_minutes], [330, 90]);
});

test('событие без order_id или с неизвестным документом пропускается', () => {
  assert.deepEqual(mapEventToRecords('document.signed', { kind: 'etrn', sha256: H.etrn }), []);
  assert.deepEqual(mapEventToRecords('document.signed', { orderId: ORDER, kind: 'contract', sha256: H.etrn }), []);
  assert.deepEqual(mapEventToRecords('document.signed', { orderId: ORDER, kind: 'etrn', sha256: 'not-a-hash' }), []);
});

test('сквозной сценарий: события ядра → блоки → payment.authorized один раз', async () => {
  const bus = mockBus();
  let t = 0;
  const clock = () => new Date(Date.UTC(2026, 11, 5, 10, 0, t++)).toISOString();
  const ledger = await createLocalLedger({ store: 'memory', clock });
  const svc = createDltService({ ledger, events: bus, logger: null, clock });
  svc.subscribe(bus);

  await bus.emit('order.created', { orderId: ORDER, order: orderRow() });
  await bus.emit('order.status_changed', { orderId: ORDER, order: orderRow({ status_changed_at: new Date('2026-12-05T08:00:00Z') }), from: 'assigned', to: 'loading' });
  await bus.emit('order.status_changed', { orderId: ORDER, order: orderRow({ loaded_at: new Date('2026-12-05T09:00:00Z'), status_changed_at: new Date('2026-12-05T09:00:00Z') }), from: 'loading', to: 'in_transit' });
  await bus.emit('telemetry.added', { orderId: ORDER, type: 'photo', sha256: H.weigh, payload: { photo_kind: 'weigh_photo' }, captured_at: '2026-12-05T08:30:00Z' });
  await bus.emit('document.signed', { orderId: ORDER, document: { id: 'd1', kind: 'etrn', sha256: H.etrn } });
  // выгрузка до подписания УПД — авто-авторизация ещё не должна сработать
  const unloadedRow = orderRow({
    loaded_at: new Date('2026-12-05T09:00:00Z'), unloaded_at: new Date('2026-12-05T20:00:00Z'), status_changed_at: new Date('2026-12-05T20:00:00Z'),
    loading_downtime_minutes: 250, unloading_downtime_minutes: 300, downtime_billable_minutes: 75, penalty_kop: 50_000,
  });
  await bus.emit('order.status_changed', { orderId: ORDER, order: unloadedRow, from: 'in_transit', to: 'unloaded' });
  assert.equal(bus.emitted.filter((e) => e.type === 'payment.authorized').length, 0);
  // подписан УПД → все условия выполнены → сигнал
  await bus.emit('document.signed', { orderId: ORDER, document: { id: 'd2', kind: 'upd', sha256: H.upd } });
  const auth = bus.emitted.filter((e) => e.type === 'payment.authorized');
  assert.equal(auth.length, 1);
  const p = auth[0].payload;
  // 75 мин × 1200 ₽/ч = 1500 ₽; 80 000 + 1 500 − 500 = 81 000 ₽
  assert.equal(p.order_id, ORDER);
  assert.equal(p.amount_kop, 8_100_000);
  assert.deepEqual(p.breakdown, { freight_kop: 8_000_000, demurrage_kop: 150_000, penalty_kop: 50_000, billable_minutes: 75 });
  assert.equal(p.idempotency_key, `dlt:auth:${ORDER}`);
  assert.match(p.block_hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(scanForPii(p), []);

  // повторы событий не дублируют блоки и сигнал
  const h = await ledger.height();
  await bus.emit('document.signed', { orderId: ORDER, document: { id: 'd2', kind: 'upd', sha256: H.upd } });
  await bus.emit('order.status_changed', { orderId: ORDER, order: unloadedRow, from: 'in_transit', to: 'unloaded' });
  assert.equal(await ledger.height(), h);
  assert.equal(bus.emitted.filter((e) => e.type === 'payment.authorized').length, 1);

  // оплата → статус paid в реестре
  await bus.emit('payment.settled', { orderId: ORDER, amountKop: 8_100_000 });
  assert.equal((await ledger.getOrderState(ORDER)).status, 'paid');
  assert.equal((await ledger.verifyIntegrity()).ok, true);
  assert.deepEqual(scanForPii((await ledger.getChain({ limit: 500 })).map((b) => b.record)), []);
  assert.equal(svc.stats.errors, 0);
});

test('спор блокирует авторизацию', async () => {
  const bus = mockBus();
  const ledger = await createLocalLedger({ store: 'memory' });
  const svc = createDltService({ ledger, events: bus, logger: null });
  svc.subscribe(bus);
  await bus.emit('order.created', { orderId: ORDER, order: orderRow() });
  await bus.emit('dispute.opened', { orderId: ORDER, reason: 'недовес' });
  const { result } = await svc.authorize({ order_id: ORDER });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => r.code === 'DISPUTED'));
  assert.equal(bus.emitted.filter((e) => e.type === 'payment.authorized').length, 0);
  assert.equal(bus.emitted.filter((e) => e.type === 'dlt.authorization_rejected').length, 1);
});

test('фасад ctx.ledger: родные и «чужие» записи модулей, отказ на ПДн', async () => {
  const ledger = await createLocalLedger({ store: 'memory' });
  const f = createCoreFacade(ledger, { clock: () => '2026-12-05T10:00:00.000Z' });
  const a = await f.append({ kind: 'status', orderId: ORDER, status: 'reserved' });
  assert.equal(a.block.record.status, 'reserved');
  const b = await f.append({ type: 'document.signed', orderId: ORDER, kind: 'upd', sha256: H.upd, idempotencyKey: 'edo:upd:1' });
  assert.equal(b.block.record.doc_type, 'upd');
  assert.equal((await f.append({ type: 'document.signed', orderId: ORDER, kind: 'upd', sha256: H.upd, idempotencyKey: 'edo:upd:1' })).duplicate, true);
  const c = await f.append({ orderId: ORDER, docType: 'etrn', sha256: H.etrn });
  assert.equal(c.block.record.doc_type, 'etrn');
  await assert.rejects(f.append({ kind: 'status', orderId: ORDER, status: 'paid', driverName: 'Иванов' }), DltValidationError);
  await assert.rejects(f.append({ orderId: ORDER, note: 'hello' }), DltValidationError);
  assert.equal((await f.listByOrder(ORDER)).length, 3);
  assert.equal((await f.verify()).ok, true);
  const v = await f.verify({ orderId: ORDER });
  assert.equal(v.integrity_ok, true);
  assert.equal(v.contract.ok, false);
  assert.equal(await ledger.height(), 3, 'dry-run проверки не пишет блоков');
});

test('частично подписанный документ (титул Т1 из ЭДО) не якорится; сумма платёжного модуля сверяется', async () => {
  assert.deepEqual(mapEventToRecords('document.signed', { orderId: ORDER, kind: 'etrn', doc_type: 'etrn', sha256: H.etrn, fully_signed: false }), []);
  assert.equal(mapEventToRecords('document.signed', { orderId: ORDER, kind: 'etrn', doc_type: 'etrn', sha256: H.etrn, fully_signed: true }).length, 1);

  const bus = mockBus();
  const ledger = await createLocalLedger({ store: 'memory' });
  const svc = createDltService({ ledger, events: bus, logger: null, claimedAmount: async () => 1 }); // платёжный модуль хочет провести 1 коп.
  svc.subscribe(bus);
  const row = orderRow({ loaded_at: new Date('2026-12-05T09:00:00Z'), unloaded_at: new Date('2026-12-05T20:00:00Z'), status_changed_at: new Date('2026-12-05T20:00:00Z') });
  await bus.emit('order.created', { orderId: ORDER, order: orderRow() });
  for (const [kind, h] of [['etrn', H.etrn], ['upd', H.upd], ['weigh_photo', H.weigh]]) await bus.emit('document.signed', { orderId: ORDER, kind, sha256: h });
  await bus.emit('order.status_changed', { orderId: ORDER, order: row, from: 'in_transit', to: 'unloaded' });
  assert.equal(bus.emitted.filter((e) => e.type === 'payment.authorized').length, 0);
  const rej = bus.emitted.filter((e) => e.type === 'dlt.authorization_rejected');
  assert.equal(rej.length, 1);
  assert.deepEqual(rej[0].payload.reasons, ['AMOUNT_MISMATCH']);
});
