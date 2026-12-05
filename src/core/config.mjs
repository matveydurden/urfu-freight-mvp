// Конфигурация только из окружения (секреты не хранятся в коде).
// Для локальной разработки читается файл .env в корне (он в .gitignore), пример — .env.example.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadDotEnv(path.join(ROOT, '.env'));

const env = process.env;
const bool = (v, d) => (v === undefined || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));
const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

export function loadConfig(overrides = {}) {
  const cfg = {
    root: ROOT,
    env: env.NODE_ENV || 'development',
    port: num(env.PORT, 3106),
    host: env.HOST || '127.0.0.1',
    databaseUrl: env.DATABASE_URL || 'postgres://reisk_app@127.0.0.1:5544/reisk_mvp',
    publicUrl: env.PUBLIC_URL || '',
    // DEMO_MODE включает быстрый вход демо-пользователей, режим «Показ» и сдвиг часов (/api/dev/*).
    demoMode: bool(env.DEMO_MODE, false), // по умолчанию выключен; в .env стенда DEMO_MODE=1
    sessionTtlHours: num(env.SESSION_TTL_HOURS, 72),
    dataDir: env.DATA_DIR || path.join(ROOT, 'data'),
    storageDriver: env.STORAGE_DRIVER || 'local', // local | s3 (minio / Yandex Object Storage / Selectel)
    downtimeNormMinutes: num(env.DOWNTIME_NORM_MINUTES, 240),
    autoAcceptHours: Math.min(48, Math.max(24, num(env.AUTO_ACCEPT_HOURS, 24))),
    fallbackOutageHours: num(env.FALLBACK_OUTAGE_HOURS, 4),
    tlsCert: env.TLS_CERT || '',
    tlsKey: env.TLS_KEY || '',
    logLevel: env.LOG_LEVEL || 'info',
    raw: env, // модули читают свои переменные (токены провайдеров) отсюда
  };
  return Object.assign(cfg, overrides);
}
