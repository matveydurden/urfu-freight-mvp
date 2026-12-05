// Модуль 4 ТЗ «Единое окно ЭДО (ЭТрН + УПД) и кнопка 115-ФЗ».
// Маршруты /api/edo/*, UI public/edo/ (+ панель карточки рейса public/edo/order-panel.mjs).
import { binary } from '../../core/http.mjs';
import { createEdoService } from './service.mjs';
import { createSqlRepo } from './repo.mjs';
import { createSqlSources } from './sources.mjs';
import { createOperator, createSigner, createStorage } from './adapters/index.mjs';

const ALL = ['customer', 'carrier', 'admin', 'observer'];
const PARTIES = ['customer', 'carrier', 'admin'];

export function wire(ctx, overrides = {}) {
  const clock = ctx.clock || { now: () => new Date() };
  const service = createEdoService({
    repo: overrides.repo || createSqlRepo(ctx.db),
    sources: overrides.sources || createSqlSources(ctx.db),
    storage: overrides.storage || createStorage({ config: ctx.config, adapters: ctx.adapters }),
    signer: overrides.signer || createSigner({ config: ctx.config }),
    operator: overrides.operator || createOperator({ config: ctx.config, clock }),
    events: ctx.events,
    clock,
    config: ctx.config,
    log: ctx.log,
    canAccessOrder: ctx.auth ? (u, o) => ctx.auth.canAccessOrder(u, o) : null,
  });
  return service;
}

export function registerRoutes(router, service, { httpError } = {}) {
  const wrap = (fn) => async (rq) => {
    try {
      return await fn(rq);
    } catch (e) {
      if (e.statusCode && httpError) throw httpError(e.statusCode, e.message, e.extra);
      throw e;
    }
  };

  router.add('GET', '/api/edo/health', {}, wrap(async () => ({ ok: true, ...service.describe(), operator_state: await service.operatorState() })));

  // единая карточка документов рейса (наблюдатель получает только хэши)
  router.add('GET', '/api/edo/orders/:id', { roles: ALL }, wrap((rq) => service.card(rq.user, rq.params.id)));
  router.add('GET', '/api/edo/orders/:id/hashes', { roles: ALL }, wrap((rq) => service.hashes(rq.user, rq.params.id)));
  router.add('POST', '/api/edo/orders/:id/generate', { roles: ['customer', 'admin'] }, wrap((rq) => service.generate(rq.user, rq.params.id, { kinds: rq.body?.kinds })));
  router.add('POST', '/api/edo/orders/:id/photos', { roles: ['carrier', 'admin'], maxBody: 12 * 1024 * 1024 }, wrap((rq) => service.uploadPhoto(rq.user, rq.params.id, rq.body || {})));
  router.add('GET', '/api/edo/orders/:id/verify', { roles: ALL }, wrap((rq) => service.verify(rq.user, rq.params.id)));
  router.add('GET', '/api/edo/orders/:id/package.zip', { roles: ['customer', 'admin'] }, wrap(async (rq) => {
    const { zip, manifest, filename } = await service.buildPackage(rq.user, rq.params.id, { allowMismatch: rq.query?.allow_mismatch === '1' });
    return binary(zip, { type: 'application/zip', filename, headers: { 'X-Integrity': manifest.integrity.ok ? 'ok' : 'mismatch', 'X-Manifest-Files': String(manifest.files.length) } });
  }));
  router.add('POST', '/api/edo/orders/:id/retry', { roles: PARTIES }, wrap((rq) => service.retryPending(rq.user, rq.params.id)));
  router.add('POST', '/api/edo/orders/:id/fallback', { roles: ['admin'] }, wrap((rq) => service.fallback(rq.user, rq.params.id, { reason: rq.body?.reason })));

  // действия с документом
  router.add('POST', '/api/edo/documents/:docId/sign', { roles: PARTIES }, wrap((rq) => service.sign(rq.user, rq.params.docId, { step: rq.body?.step, payload: rq.body?.payload })));
  router.add('POST', '/api/edo/documents/:docId/reject', { roles: PARTIES }, wrap((rq) => service.reject(rq.user, rq.params.docId, { reason: rq.body?.reason })));
  router.add('POST', '/api/edo/documents/:docId/correct', { roles: PARTIES }, wrap((rq) => service.correct(rq.user, rq.params.docId, { reason: rq.body?.reason, overrides: rq.body?.overrides })));
  router.add('GET', '/api/edo/documents/:docId/file', { roles: PARTIES }, wrap(async (rq) => {
    const f = await service.download(rq.user, rq.params.docId, { file: rq.query?.file || 'main', step: rq.query?.step || null });
    return binary(f.data, { type: f.mime, filename: f.filename, headers: { 'X-Content-SHA256': f.sha256 } });
  }));

  // проверка ZIP-пакета: тело application/zip (или JSON { dataBase64 })
  router.add('POST', '/api/edo/verify-zip', { roles: ALL, maxBody: 64 * 1024 * 1024 }, wrap((rq) => {
    const buf = rq.body?.dataBase64 ? Buffer.from(String(rq.body.dataBase64), 'base64') : rq.rawBody;
    if (!buf || !buf.length) throw Object.assign(new Error('Пришлите ZIP в теле запроса'), { statusCode: 400 });
    return service.verifyZip(rq.user, buf);
  }));

  // оператор ИС ЭПД
  router.add('GET', '/api/edo/operator', { roles: ['admin'] }, wrap(() => service.operatorState()));
  router.add('POST', '/api/edo/operator/outage', { roles: ['admin'], demoOnly: true }, wrap((rq) => service.setMockOutage(rq.user, !!rq.body?.on)));
}

export default {
  name: 'edo',

  async register(ctx) {
    const service = wire(ctx);
    ctx.edo = service;
    ctx.adapters?.register?.('edo', { listHashes: service.listHashes, describe: service.describe });
    registerRoutes(ctx.router, service, ctx.http || {});

    // автоформирование: «Водитель назначен» → договор-заявка + ЭТрН; «Выгружен» → УПД, счёт, отчёт агента.
    // Не блокируем переход статуса: генерация PDF идёт после ответа, ошибки — в лог.
    const pending = new Set();
    ctx.events?.on?.('order.status_changed', (p) => {
      const job = service.onOrderStatus(p).catch((e) => ctx.log?.warn?.('edo: автоформирование не удалось', { error: e.message, order: p?.orderId }));
      pending.add(job);
      job.finally(() => pending.delete(job));
    });
    service.idle = () => Promise.all([...pending]);
  },

  /** Дождаться фоновой генерации документов (иначе пул БД закроется посреди записи). */
  async stop(ctx) {
    await ctx.edo?.idle?.().catch(() => {});
  },

  /** Демо: сформировать документы для уже назначенных рейсов (новых рейсов модуль не создаёт). */
  async seed(ctx) {
    if (!ctx.edo || !ctx.db) return;
    const rows = await ctx.db.query(
      `SELECT o.* FROM orders o
        WHERE o.carrier_org_id IS NOT NULL AND o.status IN ('assigned','loading','in_transit','unloaded','paid','dispute')
          AND NOT EXISTS (SELECT 1 FROM order_documents d WHERE d.order_id = o.id AND d.kind IN ('contract','etrn'))
        ORDER BY o.created_at DESC LIMIT 20`,
    ).catch(() => ({ rows: [] }));
    for (const o of rows.rows) await ctx.edo.generateFor(o).catch((e) => ctx.log?.warn?.('edo seed', { error: e.message }));
  },
};
