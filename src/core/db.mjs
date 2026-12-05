// Доступ к PostgreSQL 16 (драйвер pg). Деньги — bigint в копейках, приводятся к Number.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v))); // int8 -> Number (копейки до 9e15)
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v))); // numeric -> Number

export function createDb(databaseUrl, { max = 10, log } = {}) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max });
  pool.on('error', (e) => log?.error('pg pool error', e));

  const db = {
    pool,
    /** db.query(sql, params) -> pg result ({rows, rowCount}) */
    query: (sql, params) => pool.query(sql, params),
    one: async (sql, params) => (await pool.query(sql, params)).rows[0] || null,
    many: async (sql, params) => (await pool.query(sql, params)).rows,
    /** Транзакция: fn получает клиент с теми же методами query/one/many. */
    async tx(fn) {
      const client = await pool.connect();
      const t = {
        query: (s, p) => client.query(s, p),
        one: async (s, p) => (await client.query(s, p)).rows[0] || null,
        many: async (s, p) => (await client.query(s, p)).rows,
        tx: (f) => f(t), // вложенная транзакция — тот же клиент
      };
      try {
        await client.query('BEGIN');
        const r = await fn(t);
        await client.query('COMMIT');
        return r;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
  return db;
}

/**
 * Миграции: все файлы db/migrations/NNN_*.sql по порядку имени (core 001–009, модули — свои диапазоны).
 * Каждый файл выполняется один раз в своей транзакции; учёт в schema_migrations.
 */
export async function migrate(db, dir, log) {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
  const done = new Set((await db.many('SELECT name FROM schema_migrations')).map((r) => r.name));
  const applied = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    await db.tx(async (t) => {
      await t.query('SELECT pg_advisory_xact_lock(7684)');
      if (await t.one('SELECT 1 FROM schema_migrations WHERE name=$1', [f])) return;
      await t.query(sql);
      await t.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
      applied.push(f);
    });
    log?.info(`migration applied: ${f}`);
  }
  return applied;
}

/** Полный сброс схемы public (только для тестовых БД). */
export async function resetSchema(db) {
  const { current_database: name } = await db.one('SELECT current_database()');
  if (!/test|acceptance/.test(name)) throw new Error(`resetSchema запрещён для БД ${name}`);
  await db.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
  for (const s of (await db.many(`SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname NOT IN ('public','information_schema')`))) {
    await db.query(`DROP SCHEMA IF EXISTS "${s.nspname}" CASCADE`);
  }
}
