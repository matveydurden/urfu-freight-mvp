// Модуль 6 ТЗ: приватный DLT-слой «строго без ПДн».
// LedgerAdapter: LocalLedger (по умолчанию: узел платформы + узел-наблюдатель, Ed25519, append-only в PostgreSQL)
// или FabricLedger (DLT_LEDGER=fabric, @hyperledger/fabric-gateway — заготовка).
// Подписка на события ядра → автозапись; смарт-контракт VerifyAndAuthorize → событие payment.authorized.
import path from 'node:path';
import { createLedger } from './adapters/ledger.mjs';
import { createDltService } from './service.mjs';
import { createCoreFacade } from './core-facade.mjs';
import { registerDltRoutes } from './api.mjs';
import { normalizeDocType } from './subscriber.mjs';

const services = new WeakMap(); // ctx → service (несколько приложений в одном процессе — тесты)

/** Дозапись текущего состояния рейсов ядра в реестр (идемпотентно: одинаковые записи не дублируются). */
async function backfill(ctx, service) {
  const rows = await ctx.db.many(`SELECT * FROM orders ORDER BY created_at LIMIT 2000`);
  let recorded = 0;
  for (const o of rows) {
    const before = service.stats.recorded;
    await service.handleEvent('order.created', { orderId: o.id, order: o });
    const docs = await ctx.db.many(
      `SELECT id, kind, sha256, status, updated_at FROM order_documents WHERE order_id = $1 AND sha256 IS NOT NULL ORDER BY created_at`,
      [o.id],
    );
    for (const d of docs) {
      if (!normalizeDocType(d.kind)) continue;
      if (!['signed', 'uploaded'].includes(d.status)) continue;
      await service.handleEvent('document.signed', { orderId: o.id, document_id: d.id, kind: d.kind, sha256: d.sha256, at: d.updated_at });
    }
    await service.handleEvent('order.status_changed', { orderId: o.id, order: o, to: o.status });
    recorded += service.stats.recorded - before;
  }
  return { orders: rows.length, recorded };
}

export default {
  name: 'dlt',

  async register(ctx) {
    const env = ctx.config?.raw || process.env;
    const clock = () => (ctx.clock?.now ? ctx.clock.now() : new Date()).toISOString();
    let service = null;
    const ledger = await createLedger({
      env,
      db: ctx.db,
      dataDir: path.join(ctx.config?.dataDir || path.resolve('data'), 'dlt'),
      clock,
      // Fabric: сигнал PaymentAuthorized приходит событием chaincode → пробрасываем в шину.
      onPaymentAuthorized: (payload) => ctx.events?.emit('payment.authorized', { ...payload, ledger: 'fabric', idempotency_key: `dlt:auth:${payload.order_id}` }),
    });
    service = createDltService({
      ledger,
      events: ctx.events,
      logger: ctx.log,
      clock,
      autoAuthorize: String(env.DLT_AUTO_AUTHORIZE ?? '1') !== '0',
      // payments регистрируется позже dlt — берём адаптер лениво, в момент проверки
      claimedAmount: async (orderId) => (ctx.adapters?.has?.('payments') ? ctx.adapters.get('payments').claimedAmount(orderId) : null),
      // строка заказа ядра: штраф (payments пишет orders.patch без события) и простой (driver)
      loadOrder: async (orderId) => (ctx.orders?.get ? ctx.orders.get(orderId) : null),
    });
    service.backfill = () => backfill(ctx, service);
    service.subscribe(ctx.events);
    services.set(ctx, service);

    ctx.adapters?.register?.('dlt', service);
    if (ctx.ledger?.setImpl) await ctx.ledger.setImpl(createCoreFacade(ledger, { clock }));
    registerDltRoutes(ctx, service);
    ctx.log?.info?.(`dlt: ledger=${ledger.kind} store=${ledger.storeKind || '-'}`);
  },

  async start(ctx) {
    const env = ctx.config?.raw || process.env;
    const on = env.DLT_BACKFILL !== undefined ? env.DLT_BACKFILL === '1' : Boolean(ctx.config?.demoMode);
    const service = services.get(ctx);
    if (on && service) {
      try {
        const r = await service.backfill();
        ctx.log?.info?.(`dlt backfill: orders=${r.orders} recorded=${r.recorded}`);
      } catch (e) {
        ctx.log?.warn?.(`dlt backfill: ${e.message}`);
      }
    }
  },

  async stop(ctx) {
    await services.get(ctx)?.ledger?.close?.();
  },
};
