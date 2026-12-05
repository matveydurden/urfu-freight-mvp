// Общие сервисы ядра: шина событий, часы, реестр адаптеров, прокси реестра DLT, локальное S3-хранилище.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Шина событий между модулями. emit() ждёт всех подписчиков по очереди; ошибка подписчика
 * логируется и не ломает остальных (и не откатывает уже закоммиченную операцию).
 * Имена: order.created, order.status_changed, order.reserved, telemetry.added, document.signed,
 * payment.authorized, payment.settled, dispute.opened, fallback.triggered. Подписка '*' — на все.
 */
export function createEvents(log) {
  const handlers = new Map();
  const history = []; // последние события (для отладки и «Показа»), без ПДн — только id
  return {
    on(type, fn) {
      if (!handlers.has(type)) handlers.set(type, []);
      handlers.get(type).push(fn);
      return () => handlers.set(type, handlers.get(type).filter((f) => f !== fn));
    },
    async emit(type, payload = {}) {
      history.push({ type, at: new Date().toISOString(), orderId: payload.orderId || payload.order?.id || null });
      if (history.length > 500) history.shift();
      const list = [...(handlers.get(type) || []), ...(handlers.get('*') || [])];
      const errors = [];
      for (const fn of list) {
        try { await fn(payload, type); } catch (e) { errors.push(e); log?.error(`event handler failed: ${type}`, e); }
      }
      return { delivered: list.length, errors };
    },
    history: () => history.slice(),
    listeners: (type) => (handlers.get(type) || []).length,
  };
}

/** Часы. В DEMO_MODE админ может сдвинуть время (/api/dev/clock) — чтобы показать простой 4 ч и автоакцепт 24 ч. */
export function createClock() {
  let offsetMs = 0;
  return {
    now: () => new Date(Date.now() + offsetMs),
    nowMs: () => Date.now() + offsetMs,
    offsetMs: () => offsetMs,
    advance(ms) { offsetMs += ms; return offsetMs; },
    reset() { offsetMs = 0; },
  };
}

/** Реестр адаптеров: модули регистрируют реализации (adapters.register('bank', impl)), другие берут get('bank'). */
export function createAdapters() {
  const map = new Map();
  return {
    register(name, impl) { map.set(name, impl); return impl; },
    get(name) {
      if (!map.has(name)) throw new Error(`Адаптер «${name}» не зарегистрирован`);
      return map.get(name);
    },
    has: (name) => map.has(name),
    list: () => [...map.keys()],
  };
}

/**
 * Прокси реестра DLT. Модуль dlt вызывает ledger.setImpl(impl). До этого записи копятся в очереди
 * и сбрасываются в реализацию при подключении. Интерфейс LedgerAdapter: append(record), listByOrder(orderId), verify().
 */
export function createLedgerProxy(log) {
  let impl = null;
  const pending = [];
  return {
    get ready() { return !!impl; },
    async setImpl(i) {
      impl = i;
      while (pending.length) {
        const { record, resolve, reject } = pending.shift();
        impl.append(record).then(resolve, reject);
      }
    },
    impl: () => impl,
    append(record) {
      if (impl) return impl.append(record);
      log?.warn('ledger impl not ready, queued');
      return new Promise((resolve, reject) => pending.push({ record, resolve, reject }));
    },
    listByOrder(orderId) { return impl ? impl.listByOrder(orderId) : Promise.resolve([]); },
    verify(...a) { return impl ? impl.verify(...a) : Promise.resolve({ ok: false, reason: 'DLT-модуль не подключён' }); },
  };
}

/**
 * Локальное S3-совместимое хранилище (интерфейс как у S3/MinIO: putObject/getObject/headObject/deleteObject/listObjects).
 * Файлы: <dataDir>/s3/<bucket>/<key>, метаданные — рядом в .meta.json. Боевой адаптер S3 (MinIO/Yandex/Selectel)
 * реализует тот же интерфейс и регистрируется вместо этого при STORAGE_DRIVER=s3.
 */
export function createLocalStorage({ dataDir, bucket = process.env.S3_BUCKET || 'reisk-docs' }) {
  const base = path.join(dataDir, 's3', bucket);
  const fileOf = (key) => {
    const p = path.normalize(path.join(base, key));
    if (!p.startsWith(base + path.sep)) throw new Error('Недопустимый ключ объекта');
    return p;
  };
  return {
    driver: 'local',
    bucket,
    async putObject({ key, body, contentType = 'application/octet-stream', metadata = {} }) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      const f = fileOf(key);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const tmp = `${f}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, f);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const meta = { contentType, size: buf.length, sha256, etag: crypto.createHash('md5').update(buf).digest('hex'), metadata, lastModified: new Date().toISOString() };
      fs.writeFileSync(`${f}.meta.json`, JSON.stringify(meta));
      return { bucket, key, ...meta };
    },
    async getObject(key) {
      const f = fileOf(key);
      if (!fs.existsSync(f)) throw Object.assign(new Error(`Объект не найден: ${key}`), { statusCode: 404 });
      const meta = fs.existsSync(`${f}.meta.json`) ? JSON.parse(fs.readFileSync(`${f}.meta.json`, 'utf8')) : {};
      return { body: fs.readFileSync(f), ...meta };
    },
    async headObject(key) {
      const f = fileOf(key);
      if (!fs.existsSync(f)) return null;
      return fs.existsSync(`${f}.meta.json`) ? JSON.parse(fs.readFileSync(`${f}.meta.json`, 'utf8')) : { size: fs.statSync(f).size };
    },
    async deleteObject(key) {
      const f = fileOf(key);
      fs.rmSync(f, { force: true });
      fs.rmSync(`${f}.meta.json`, { force: true });
    },
    async listObjects(prefix = '') {
      const dir = path.join(base, prefix);
      const out = [];
      const walk = (d) => {
        if (!fs.existsSync(d)) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (!e.name.endsWith('.meta.json') && !e.name.endsWith('.tmp')) out.push(path.relative(base, p));
        }
      };
      walk(fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? dir : path.dirname(dir));
      return out.filter((k) => k.startsWith(prefix)).sort();
    },
  };
}

/** Уведомления по умолчанию (мок): копит сообщения в памяти. Модуль driver подменяет Telegram-адаптером. */
export function createMockNotify() {
  const outbox = [];
  return {
    provider: 'mock',
    async send({ userId, text, orderId, kind }) {
      const m = { id: crypto.randomUUID(), userId, orderId: orderId || null, kind: kind || 'info', text, at: new Date().toISOString(), status: 'mock' };
      outbox.push(m);
      if (outbox.length > 1000) outbox.shift();
      return m;
    },
    outbox: () => outbox.slice(),
  };
}
