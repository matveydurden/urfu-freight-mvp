// Точка входа для `node --test tests/payments/`: подключает все тест-файлы каталога.
// Для глоба `tests/**/*.test.mjs` этот файл не нужен и под шаблон не попадает.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.test.mjs')).sort()) {
  await import(pathToFileURL(path.join(dir, f)).href);
}
