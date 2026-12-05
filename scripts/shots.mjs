// Снимки экранов 390/1440: node scripts/shots.mjs [baseUrl] [имя-набора]
// Требует playwright-core (PLAYWRIGHT_CORE=путь к index.mjs) и Chrome (channel chrome).
import fs from 'node:fs';
import path from 'node:path';
const PW = process.env.PLAYWRIGHT_CORE || '/home/mtv/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core/index.mjs';
const { chromium } = await import(PW);
const base = process.argv[2] || 'http://127.0.0.1:3106';
const only = process.argv[3] || '';
const out = path.resolve('shots');
fs.mkdirSync(out, { recursive: true });
const PAGES = JSON.parse(process.env.SHOTS || 'null') || [
  { name: 'login', path: '/app/#/login' },
  { name: 'orders-customer', path: '/app/#/orders', role: 'customer' },
];
const browser = await chromium.launch({ channel: 'chrome' });
for (const [w, h] of [[1440, 900], [390, 844]]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  for (const p of PAGES) {
    if (only && !p.name.startsWith(only)) continue;
    if (p.role) await page.request.post(base + '/api/auth/demo-login', { data: p.userId ? { userId: p.userId } : { role: p.role } });
    else await page.request.post(base + '/api/auth/logout');
    await page.goto(base + p.path, { waitUntil: 'networkidle' }).catch(() => {});
    await page.waitForTimeout(p.wait || 900);
    if (p.click) for (const c of [].concat(p.click)) { await page.click(c).catch((e) => console.error('click', c, e.message)); await page.waitForTimeout(p.clickWait || 1500); }
    const file = path.join(out, `${p.name}-${w}.png`);
    await page.screenshot({ path: file, fullPage: !!p.full });
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    console.log(file, sw > w ? `ГОРИЗОНТАЛЬНЫЙ СКРОЛЛ ${sw}>${w}` : 'ok');
  }
  await ctx.close();
}
await browser.close();
