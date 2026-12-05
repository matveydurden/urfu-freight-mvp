// Применить миграции db/migrations к DATABASE_URL (из env/.env).
import path from 'node:path';
import { loadConfig } from '../src/core/config.mjs';
import { createDb, migrate } from '../src/core/db.mjs';
import { createLogger } from '../src/core/log.mjs';
const cfg = loadConfig();
const db = createDb(cfg.databaseUrl);
const applied = await migrate(db, path.join(cfg.root, 'db', 'migrations'), createLogger('info'));
console.log(applied.length ? `применено: ${applied.join(', ')}` : 'миграции актуальны');
await db.close();
