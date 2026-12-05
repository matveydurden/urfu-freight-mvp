// Хелпер тестов: поднимает приложение на отдельной тестовой БД и эфемерном порту.
// Каждый модуль использует СВОЮ БД (reisk_test_<имя>), чтобы параллельные прогоны не мешали друг другу.
//   const t = await startTestApp({ name: 'pricing', modules: ['pricing'] });
//   const { token } = await t.login('customer');   // демо-пользователь роли
//   const r = await t.api('POST', '/api/orders', body, token);  // -> { status, body, headers }
//   await t.close();
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { createApp } from '../../src/core/app.mjs';
import { createDb, resetSchema } from '../../src/core/db.mjs';
import { createLogger } from '../../src/core/log.mjs';

const BASE_URL = process.env.TEST_DATABASE_BASE || 'postgres://reisk_app@127.0.0.1:5544';

export async function ensureDatabase(name) {
  const c = new pg.Client({ connectionString: `${BASE_URL}/postgres` });
  await c.connect();
  try {
    const r = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!r.rowCount) await c.query(`CREATE DATABASE "${name}"`);
  } finally { await c.end(); }
  return `${BASE_URL}/${name}`;
}

/**
 * opts: { name: 'core' (суффикс БД), modules: [...] | undefined (все), config: {...}, reset: true }
 */
export async function startTestApp(opts = {}) {
  const dbName = `reisk_test_${(opts.name || 'core').replace(/\W/g, '_')}`;
  const url = await ensureDatabase(dbName);
  const db = createDb(url, { max: 10 });
  if (opts.reset !== false) await resetSchema(db);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `reisk-${opts.name || 'core'}-`));
  const app = await createApp({
    db,
    log: opts.log || createLogger(process.env.TEST_LOG || 'error'),
    modules: opts.modules,
    seed: true,
    config: { databaseUrl: url, demoMode: true, dataDir, ...(opts.config || {}) },
  });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  async function api(method, p, body, token, headers = {}) {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    let payload;
    if (body !== undefined && body !== null) {
      if (Buffer.isBuffer(body) || typeof body === 'string') payload = body;
      else { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
    }
    const res = await fetch(base + p, { method, headers: h, body: payload });
    const ct = res.headers.get('content-type') || '';
    const out = ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, body: out, headers: res.headers };
  }

  async function login(roleOrUserId) {
    const isId = /^[0-9a-f-]{36}$/i.test(roleOrUserId);
    const r = await api('POST', '/api/auth/demo-login', isId ? { userId: roleOrUserId } : { role: roleOrUserId });
    if (r.status !== 200) throw new Error(`login failed: ${JSON.stringify(r.body)}`);
    return r.body;
  }

  return {
    app, ctx: app.ctx, db, base, api, login, dataDir,
    async close() {
      await app.close();
      await db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
