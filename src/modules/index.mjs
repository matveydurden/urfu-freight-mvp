// Загрузчик модулей. Каждый модуль: src/modules/<имя>/index.mjs -> export default { name, register(ctx), seed?(ctx), start?(ctx), stop?(ctx) }.
// Порядок загрузки — по списку ORDER (модуль может дописать сюда свою строку), остальные найденные папки — следом по алфавиту.
// ctx = { router, db, auth, events, config, adapters, ledger, clock, orders, log, http }
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));

export const ORDER = [
  'dlt', // реестр подключается первым: остальные пишут в ctx.ledger
  'onboarding',
  'pricing',
  'driver',
  'edo',
  'payments',
];

export function discoverModules() {
  const found = fs.readdirSync(DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(DIR, e.name, 'index.mjs')))
    .map((e) => e.name);
  const ordered = ORDER.filter((n) => found.includes(n));
  return [...ordered, ...found.filter((n) => !ORDER.includes(n)).sort()];
}

/** names — необязательный список (для тестов отдельного модуля); по умолчанию — все найденные. */
export async function loadModules(ctx, names) {
  const list = names || (process.env.MODULES ? process.env.MODULES.split(',').map((s) => s.trim()).filter(Boolean) : discoverModules());
  const loaded = [];
  for (const name of list) {
    const file = path.join(DIR, name, 'index.mjs');
    if (!fs.existsSync(file)) { ctx.log?.warn(`module not found: ${name}`); continue; }
    const mod = (await import(pathToFileURL(file).href)).default;
    if (!mod || typeof mod.register !== 'function') throw new Error(`Модуль ${name}: нет export default { name, register }`);
    await mod.register(ctx);
    loaded.push({ ...mod, name: mod.name || name });
    ctx.log?.info(`module loaded: ${mod.name || name}`);
  }
  return loaded;
}
