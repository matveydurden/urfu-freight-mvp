// РейсКонтроль MVP v1 — точка входа. Порт по умолчанию 3106 (PORT, HOST из env).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './src/core/app.mjs';

export { createApp };

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const app = await createApp();
  const addr = await app.listen();
  console.log(`РейсКонтроль v1: http${app.config.tlsCert ? 's' : ''}://${addr.address}:${addr.port} (модули: ${app.ctx.modules.join(', ') || 'нет'})`);
  const shutdown = async () => { await app.close().catch(() => {}); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
