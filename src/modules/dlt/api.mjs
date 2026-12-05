// HTTP API модуля dlt. Обработчики в стиле ядра: async (rq) => объект | reply(...).
// Наблюдатель (observer) — только чтение; админ — плюс ручной вызов контракта и демо подмены.
import { isSha256Hex } from './canonical.mjs';
import { recordHash } from './chain.mjs';
import { DltValidationError, STATUS_LABELS_RU, SCHEMA_VERSION } from './record-schema.mjs';
import { CONTRACT_VERSION, DEFAULT_REQUIRED_DOCS } from './contract.mjs';

const READ_ROLES = ['observer', 'admin'];
const ANY_ROLE = ['observer', 'admin', 'customer', 'carrier'];

function toInt(v, d, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return d;
  return Math.min(max, Math.max(min, n));
}

/** Правдоподобная «подмена» записи для демо: сумма, минуты, хэш документа, статус или время. */
export function tamperPatch(r) {
  if (r.doc_hash) return { doc_hash: (r.doc_hash[0] === 'f' ? '0' : 'f') + r.doc_hash.slice(1) };
  if (Number.isSafeInteger(r.amount_kop)) return { amount_kop: r.amount_kop + 10_000_000 };
  if (Number.isSafeInteger(r.freight_kop)) return { freight_kop: r.freight_kop + 10_000_000 };
  if (Number.isSafeInteger(r.demurrage_minutes)) return { demurrage_minutes: r.demurrage_minutes + 600 };
  if (r.status) return { status: r.status === 'paid' ? 'dispute' : 'paid' };
  if (r.unloaded_at) return { unloaded_at: new Date(Date.parse(r.unloaded_at) - 6 * 3600e3).toISOString() };
  if (r.loaded_at) return { loaded_at: new Date(Date.parse(r.loaded_at) + 6 * 3600e3).toISOString() };
  return { at: new Date(Date.parse(r.at) - 3600e3).toISOString() };
}

function asHttp(e, httpError) {
  if (e instanceof DltValidationError) return httpError(422, e.message, { errors: e.errors });
  return e;
}

export function registerDltRoutes(ctx, service) {
  const { router, auth, orders } = ctx;
  const { httpError, reply } = ctx.http;
  const ledger = service.ledger;

  auth.definePermission?.('dlt.read', READ_ROLES);
  auth.definePermission?.('dlt.authorize', ['admin']);
  auth.definePermission?.('dlt.demo', ['admin']);

  // Заказчик/перевозчик видят реестр только своих рейсов; наблюдатель и админ — любой (там нет ПДн).
  async function assertOrderReadable(rq, orderId) {
    if (READ_ROLES.includes(rq.user.role)) return;
    const o = orders?.get ? await orders.get(orderId) : null;
    if (!o || !auth.canAccessOrder(rq.user, o)) throw httpError(404, 'Рейс не найден');
  }

  router.add('GET', '/api/dlt/status', { roles: ANY_ROLE }, async () => ({
    ...(await ledger.status()),
    store: ledger.storeKind || null,
    schema: SCHEMA_VERSION,
    contract_version: CONTRACT_VERSION,
    required_docs: DEFAULT_REQUIRED_DOCS,
    statuses: STATUS_LABELS_RU,
    subscriber: service.stats,
  }));

  router.add('GET', '/api/dlt/blocks', { roles: READ_ROLES }, async (rq) => {
    const limit = toInt(rq.query.limit, 50, 1, 500);
    const height = (await ledger.height()) || 0;
    // по умолчанию — последние блоки
    const from = rq.query.from ? toInt(rq.query.from, 1, 1, Number.MAX_SAFE_INTEGER) : Math.max(1, height - limit + 1);
    const node = rq.query.node === 'observer' && ledger.observers?.[0] ? ledger.observers[0] : null;
    const blocks = node ? await node.store.list({ from, limit }) : await ledger.getChain({ from, limit });
    return { node: node ? node.nodeId : ledger.identity?.nodeId || ledger.kind, height, from, limit, blocks };
  });

  router.add('GET', '/api/dlt/integrity', { roles: READ_ROLES }, async () => ledger.verifyIntegrity());

  router.add('GET', '/api/dlt/orders/:orderId', { roles: ANY_ROLE }, async (rq) => {
    const orderId = String(rq.params.orderId);
    await assertOrderReadable(rq, orderId);
    const blocks = await ledger.getHistory(orderId);
    const observer = ledger.observers?.[0];
    const replica = observer ? await observer.store.listByOrder(orderId) : [];
    const replicaByIndex = new Map(replica.map((b) => [b.index, b]));
    const state = await ledger.getOrderState(orderId);
    const preview = ledger.kind === 'local' ? (await ledger.verifyAndAuthorize({ order_id: orderId, dryRun: true })).result : null;
    return {
      order_id: orderId,
      state,
      contract_preview: preview,
      blocks: blocks.map((b) => {
        const r = replicaByIndex.get(b.index);
        // record_hash пересчитываем из самой записи: правка строки в БД без пересчёта хэшей тоже видна
        let actual = null;
        try {
          actual = recordHash(b.record);
        } catch {
          actual = null;
        }
        const match = r ? r.hash === b.hash && r.record_hash === b.record_hash && actual === r.record_hash : null;
        return { ...b, observer_hash: r ? r.hash : null, observer_record_hash: r ? r.record_hash : null, replica_match: match };
      }),
    };
  });

  // Проверка хэша документа любым участником (и без входа): документ хэшируется у пользователя в браузере,
  // на сервер уходит только SHA-256. Ответ не содержит ПДн.
  router.add('GET', '/api/dlt/verify', { public: true }, async (rq) => {
    const h = String(rq.query.sha256 || '').trim().toLowerCase();
    if (!isSha256Hex(h)) throw httpError(400, 'Передайте sha256 — 64 шестнадцатеричных символа');
    const { platform, observers } = await ledger.findDocumentHash(h);
    const matches = platform.map((b) => {
      const confirmations = Object.entries(observers).map(([node, list]) => {
        const r = list.find((x) => x.index === b.index);
        let actual = null;
        try {
          actual = recordHash(b.record);
        } catch {
          actual = null;
        }
        return { node, confirmed: Boolean(r && r.hash === b.hash && r.record_hash === b.record_hash && actual === r.record_hash) };
      });
      return {
        order_id: b.record.order_id,
        doc_type: b.record.doc_type,
        anchored_at: b.timestamp,
        signed_at: b.record.at,
        block_index: b.index,
        block_hash: b.hash,
        observer_confirmations: confirmations,
      };
    });
    return { sha256: h, found: matches.length > 0, ledger: ledger.kind, matches };
  });

  router.add('POST', '/api/dlt/records', { roles: ['admin'] }, async (rq) => {
    try {
      const { idempotency_key: key = null, ...record } = rq.body || {};
      const r = await ledger.append(record, { idempotencyKey: key });
      return reply(r.duplicate ? 200 : 201, { duplicate: r.duplicate, block: r.block, replicated: r.replicated });
    } catch (e) {
      throw asHttp(e, httpError);
    }
  });

  // Ручной вызов смарт-контракта (админ). Платёжный модуль вызывает то же через ctx.adapters.get('dlt').authorize(...).
  router.add('POST', '/api/dlt/orders/:orderId/authorize', { roles: ['admin'] }, async (rq) => {
    auth.assertCan(rq, 'dlt.authorize');
    const b = rq.body || {};
    const claimed = b.claimed_amount_kop ?? b.claimedAmountKop ?? null;
    if (claimed !== null && !Number.isSafeInteger(claimed)) throw httpError(400, 'claimed_amount_kop — целое число копеек');
    const presented = b.presented && typeof b.presented === 'object' ? b.presented : null;
    const { result, block } = await service.authorize({ order_id: String(rq.params.orderId), presented, claimed_amount_kop: claimed });
    return reply(result.ok ? 200 : 409, { result, block_index: block?.index ?? null, block_hash: block?.hash ?? null });
  });

  // ---- Демо (только DEMO_MODE): подмена блока на узле платформы и восстановление из реплики наблюдателя ----
  router.add('POST', '/api/dlt/demo/tamper', { roles: ['admin'], demoOnly: true }, async (rq) => {
    if (typeof ledger.tamper !== 'function') throw httpError(400, 'Подмена доступна только для LocalLedger');
    if (ctx.config.raw?.DLT_DEMO_TAMPER === '0') throw httpError(403, 'Демо подмены отключено (DLT_DEMO_TAMPER=0)');
    const height = await ledger.height();
    const index = toInt(rq.body?.index, height, 1, height);
    if (!height) throw httpError(409, 'Реестр пуст');
    const mode = rq.body?.mode === 'resign' ? 'resign' : 'raw';
    const block = (await ledger.getChain({ from: index, limit: 1 }))[0];
    // Подмена без ПДн: меняем сумму/минуты/хэш, а не добавляем текст.
    const r = await ledger.tamper(index, tamperPatch(block.record), mode);
    return { ...r, integrity: await ledger.verifyIntegrity() };
  });

  router.add('POST', '/api/dlt/demo/heal', { roles: ['admin'], demoOnly: true }, async () => {
    if (typeof ledger.healFromObserver !== 'function') throw httpError(400, 'Только для LocalLedger');
    const r = await ledger.healFromObserver();
    return { ...r, integrity: await ledger.verifyIntegrity() };
  });

  // Дозапись текущего состояния рейсов ядра (если DLT подключили позже рейсов). Идемпотентно.
  router.add('POST', '/api/dlt/backfill', { roles: ['admin'] }, async () => service.backfill?.() ?? { skipped: true });
}
