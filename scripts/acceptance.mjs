// Сквозная приёмка MVP по 5 критериям ТЗ (п.6). Запуск: npm run acceptance
// Поднимает приложение со ВСЕМИ модулями на отдельной БД reisk_test_acceptance (эфемерный порт),
// проходит сценарии через HTTP API (и через браузер, если доступен playwright-core + Chrome),
// печатает PASS/FAIL по каждому критерию и пишет отчёт docs/ACCEPTANCE_REPORT.md + shots/acceptance.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestApp } from '../tests/helpers/app.mjs';
import { CRITERIA } from './acceptance/criteria.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const noBrowser = args.has('--no-browser') || process.env.ACCEPTANCE_NO_BROWSER === '1';

async function loadBrowser() {
  if (noBrowser) return { reason: 'отключено флагом --no-browser' };
  const candidates = [process.env.PLAYWRIGHT_CORE, '/home/mtv/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core/index.mjs'].filter(Boolean);
  for (const c of candidates) {
    if (!fs.existsSync(c)) continue;
    try {
      const { chromium } = await import(c);
      const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome' });
      return { browser };
    } catch (e) { return { reason: `браузер не запустился: ${e.message.split('\n')[0]}` }; }
  }
  return { reason: 'playwright-core не найден (PLAYWRIGHT_CORE)' };
}

const started = Date.now();
const t = await startTestApp({ name: 'acceptance', config: { logLevel: 'error' } });
const { browser, reason: browserSkip } = await loadBrowser();
const env = { t, browser, browserSkip, root: ROOT, evidence: {} };
const results = [];
console.log(`\nРейсКонтроль · приёмка MVP · ${new Date().toISOString()} · ${t.base} · модули: ${t.ctx.modules.join(', ')}`);
console.log(`Браузерная часть: ${browser ? 'Chrome (playwright-core)' : `SKIP — ${browserSkip}`}\n`);

for (const c of CRITERIA) {
  const checks = [];
  const check = (name, ok, detail = '') => { checks.push({ name, ok: ok === true ? 'PASS' : ok === 'SKIP' ? 'SKIP' : 'FAIL', detail: String(detail ?? '') }); return ok === true; };
  const t0 = Date.now();
  try {
    await c.run({ ...env, check });
  } catch (e) {
    checks.push({ name: 'исключение', ok: 'FAIL', detail: `${e.message}${e.data ? ' ' + JSON.stringify(e.data).slice(0, 300) : ''}` });
  }
  const verdict = checks.some((x) => x.ok === 'FAIL') ? 'FAIL' : checks.every((x) => x.ok === 'SKIP') ? 'SKIP' : 'PASS';
  results.push({ id: c.id, title: c.title, verdict, note: c.note || '', ms: Date.now() - t0, checks });
  console.log(`${verdict === 'PASS' ? '✔' : verdict === 'SKIP' ? '–' : '✘'} Критерий ${c.id}: ${verdict} — ${c.title} (${((Date.now() - t0) / 1000).toFixed(1)} с)`);
  for (const x of checks) console.log(`    ${x.ok.padEnd(4)} ${x.name}${x.detail ? ` — ${x.detail}` : ''}`);
}

await browser?.close();
await t.close();

const total = results.length;
const passed = results.filter((r) => r.verdict === 'PASS').length;
console.log(`\nИтого: ${passed}/${total} критериев PASS за ${((Date.now() - started) / 1000).toFixed(1)} с\n`);

const md = [
  '# Отчёт приёмки MVP «РейсКонтроль» v1',
  '',
  `Сформирован автоматически: \`npm run acceptance\` · ${new Date().toISOString()} · браузерная часть: ${browser ? 'Chrome (playwright-core)' : `SKIP (${browserSkip})`}`,
  '',
  '| № | Критерий ТЗ | Итог | Примечание |',
  '|---|---|---|---|',
  ...results.map((r) => `| ${r.id} | ${r.title} | **${r.verdict}** | ${r.note} |`),
  '',
  ...results.flatMap((r) => [`## Критерий ${r.id}: ${r.title} — ${r.verdict}`, '', ...r.checks.map((x) => `- ${x.ok} — ${x.name}${x.detail ? `: ${x.detail}` : ''}`), '']),
  `Итого: ${passed}/${total} PASS.`,
  '',
].join('\n');
fs.writeFileSync(path.join(ROOT, 'docs', 'ACCEPTANCE_REPORT.md'), md);
fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'shots', 'acceptance.json'), JSON.stringify({ at: new Date().toISOString(), results, evidence: env.evidence }, null, 2));
process.exit(passed === total ? 0 : 1);
