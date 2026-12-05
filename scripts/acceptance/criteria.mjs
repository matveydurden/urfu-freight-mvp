// Пять критериев приёмки ТЗ (п.6). Каждый — набор проверок через HTTP API (и браузер, если доступен).
// Основной рейс проходит общий сценарий public/show/scenario.mjs — тот же, что видит зритель «Показа».
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScenario, IDS, uuid, uniqueJpeg, zoneVisit } from '../../public/show/scenario.mjs';
import { createHttp } from './http.mjs';
import { makeInn, makeAccount, DEMO_BIK } from '../../src/core/demo.mjs';

const rub = (kop) => `${Math.round(Number(kop) / 100).toLocaleString('ru-RU')} ₽`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shared = {}; // основной рейс сценария переиспользуется критериями 3–4

async function mainScenario(env) {
  if (shared.S) return shared.S;
  const { http, loginAs } = createHttp(env.t.base);
  const S = createScenario({ http, loginAs, sandbox: null });
  await S.init();
  S.http = http;
  S.loginAs = loginAs;
  S.results = {};
  S.timing = {};
  for (const st of S.steps) {
    if (st.dot === 'Сбой 4 ч') continue; // критерий 5 проверяется отдельно
    const t0 = Date.now();
    S.results[st.dot] = await st.run();
    S.timing[st.dot] = Date.now() - t0;
  }
  shared.S = S;
  return S;
}

function launchContext(browser, opts = {}) {
  return browser.newContext({ locale: 'ru-RU', timezoneId: 'Asia/Yekaterinburg', ...opts });
}

// ---------------------------------------------------------------- 1
const c1 = {
  id: 1,
  title: 'Менеджер создаёт заявку с вилкой цены и выбирает водителя за ≤ 5 минут',
  async run(env) {
    const { check, t } = env;
    const S = await mainScenario(env);
    const o = S.results['Водитель']; // заявка в момент создания
    const q = S.state.quote;
    check('вилка рассчитана по маршруту и справочнику ставок', q.price_min_kop > 0 && q.price_max_kop > q.price_min_kop, `${q.route.distance_km} км (${q.route.provider}), ${rub(q.price_min_kop)} – ${rub(q.price_max_kop)}`);
    check('водитель выбран из каталога (региона/кузов/длина/тоннаж)', !!o.driver_user_id && S.state.candidates.length > 0, `${S.state.candidates.length} кандидатов, выбран ${S.state.pick?.name}`);
    check('ставка в пределах вилки, комиссия по тарифу «Старт» 3%', o.freight_kop >= o.price_min_kop && o.freight_kop <= o.price_max_kop && o.commission_kop === Math.round(o.freight_kop * 0.03), `${rub(o.freight_kop)}, комиссия ${rub(o.commission_kop)}`);
    const cust = await t.login('customer');
    const out = await t.api('POST', '/api/orders', { fromCity: 'Екатеринбург', toCity: 'Челябинск', metalType: 'rebar', weightT: 20, freightRub: 5000, priceMinRub: 1000, priceMaxRub: 100000, allow_out_of_corridor: true, driverUserId: IDS.carrier, vehicleId: '00000000-0000-4000-8000-0000000000e1' }, cust.token);
    check('ставку вне вилки сервер отклоняет, подменить вилку с клиента нельзя (422)', out.status === 422, `HTTP ${out.status}: ${out.body.error || ''}`);
    const apiMs = Date.parse(o.created_at) - Date.parse(o.draft_started_at);
    check('API: от начала заявки до выбора водителя ≤ 5 мин', apiMs <= 300000, `${(apiMs / 1000).toFixed(2)} с`);
    const adm = await t.login('admin');
    const m = await t.api('GET', '/api/pricing/metrics/time-to-order?days=1', null, adm.token);
    check('метрика «доля заявок ≤ 5 мин» считается', m.status === 200 && m.body.orders >= 1, `заявок ${m.body.orders}, в пределах 5 мин ${m.body.within_5min}, медиана ${m.body.median_sec ?? m.body.median_seconds ?? '—'} с`);

    if (!env.browser) { check('браузер: мастер заявки /pricing/order.html', 'SKIP', env.browserSkip); return; }
    const ctx = await launchContext(env.browser, { viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    try {
      await ctx.request.post(`${t.base}/api/auth/demo-login`, { data: { role: 'customer' } });
      const t0 = Date.now();
      await page.goto(`${t.base}/pricing/order.html?from=ekb&to=chel&metal=rebar&w=20`, { waitUntil: 'networkidle' });
      await page.locator('#next1:not([disabled])').waitFor({ timeout: 15000 });
      await page.click('#next1');
      await page.locator('#f2').waitFor({ timeout: 15000 });
      await page.click('#f2 button[type=submit]');
      await page.locator('#create').waitFor({ timeout: 15000 });
      await page.click('#create');
      await page.locator('.done-hero').waitFor({ timeout: 15000 });
      const uiMs = Date.now() - t0;
      const shown = (await page.locator('.done-hero .big').textContent()).trim();
      const kicker = (await page.locator('.done-hero .kicker').textContent()).trim();
      await page.screenshot({ path: path.join(env.root, 'shots', 'acceptance-c1-order-1440.png') });
      check('браузер: заявка с вилкой и водителем создана в мастере за ≤ 5 мин', uiMs <= 300000 && /создана/.test(kicker), `${(uiMs / 1000).toFixed(1)} с (на экране ${shown}), ${kicker}`);
    } finally { await ctx.close(); }
  },
};

// ---------------------------------------------------------------- 2
const c2 = {
  id: 2,
  title: 'Водитель бесплатно регистрируется, проходит проверку ИНН/СТС и фиксирует погрузку без интернета (доотправка при появлении сети)',
  async run(env) {
    const { check, t } = env;
    // --- регистрация 0 ₽ ---
    const phone = `+7900${String(Date.now()).slice(-7)}`;
    const otp = await t.api('POST', '/api/auth/otp/request', { phone });
    const ver = await t.api('POST', '/api/auth/otp/verify', { phone, code: otp.body.devCode });
    check('телефон подтверждён одноразовым кодом', ver.status === 200 && ver.body.registered === false && !!ver.body.phoneToken, `код ${otp.body.devCode ? 'получен (демо)' : 'нет'}`);
    const badInn = await t.api('POST', '/api/onboarding/inn/check', { inn: '0066004001', kind: 'carrier' });
    check('ИНН с неверной контрольной суммой отклоняется', badInn.status >= 400 || badInn.body.valid === false || badInn.body.ok === false, `HTTP ${badInn.status}`);
    const inn = makeInn(`00660${String(Date.now()).slice(-5)}`);
    const innCheck = await t.api('POST', '/api/onboarding/inn/check', { inn, kind: 'carrier' });
    const kyc = innCheck.body.kyc || innCheck.body;
    check('автопроверка ИНН через адаптер (мок Контур.Фокус/DaData): статус, долги, НДС', innCheck.status === 200 && !!(kyc.kyc_status || kyc.status), `KYC ${kyc.kyc_status || kyc.status}, провайдер ${innCheck.body.provider || kyc.provider || 'mock'}`);
    const meta = (await t.api('GET', '/api/onboarding/meta')).body;
    const consentVersion = meta.consent?.version || meta.consent_version || meta.version;
    const reg = await t.api('POST', '/api/onboarding/register', {
      kind: 'carrier', phoneToken: ver.body.phoneToken, full_name: 'Тестов Водитель Приёмкин (вымышл.)', inn, region_code: '66', city: 'Екатеринбург', regions: ['66', '74'],
      bank: { bik: DEMO_BIK, account: makeAccount(DEMO_BIK, '40802', String(Date.now()).slice(-11)) },
      vehicle: { body_type: 'shalanda', length_m: 13.6, capacity_t: 20, has_koniki: true, reg_number: 'М000ОР196', sts_number: '0000000099', regions: ['66', '74'] },
      consent: { accepted: true, version: consentVersion },
    });
    check('регистрация перевозчика с opt-in 152-ФЗ — бесплатно (0 ₽)', reg.status === 201, `HTTP ${reg.status} ${reg.status !== 201 ? JSON.stringify(reg.body).slice(0, 200) : ''}`);
    const token = (reg.headers.get('set-cookie') || '').match(/rk_session=([^;]+)/)?.[1] || reg.body.token;
    const me = await t.api('GET', '/api/onboarding/me', null, token);
    const vehicle = (me.body.vehicles || [])[0];
    const sts = vehicle && await t.api('POST', `/api/onboarding/me/vehicles/${vehicle.id}/sts`, { dataBase64: uniqueJpeg(), filename: 'sts.jpg' }, token);
    check('фото СТС загружено в S3-совместимое хранилище (SHA-256)', sts?.status === 200 || sts?.status === 201, `HTTP ${sts?.status}`);
    const adm = await t.login('admin');
    const profiles = await t.api('GET', `/api/onboarding/admin/profiles?q=${inn}`, null, adm.token);
    const prof = (profiles.body.profiles || profiles.body.items || [])[0];
    const mod = prof && await t.api('POST', `/api/onboarding/admin/profiles/${prof.id || prof.org_id}/moderate`, { action: 'approve', note: 'приёмка' }, adm.token);
    check('модерация: машина verified, перевозчик в каталоге', mod?.status === 200, `HTTP ${mod?.status} ${mod?.status !== 200 ? JSON.stringify(mod?.body).slice(0, 200) : ''}`);
    const meUser = (await t.api('GET', '/api/auth/me', null, token)).body.user;
    const cust = await t.login('customer');
    const match = await t.api('POST', '/api/pricing/match', { from_city: 'Екатеринбург', to_city: 'Челябинск', metal: 'pipe', weight_t: 18, limit: 50 }, cust.token);
    const inCatalog = (match.body.candidates || []).find((c) => c.vehicle?.driver_user_id === meUser?.id);
    check('новый водитель доступен заказчику в подборе', !!inCatalog, inCatalog ? `балл ${inCatalog.score}` : 'не найден');

    // --- офлайн-погрузка через API (очередь телефона = /api/driver/sync) ---
    if (inCatalog) {
      const { http, loginAs, tokens } = createHttp(t.base);
      await loginAs('customer', IDS.customer);
      tokens.carrier = token;
      const o = (await http('POST', '/api/orders', { fromCity: 'Екатеринбург', toCity: 'Челябинск', metalType: 'pipe', weightT: 18, driverUserId: meUser.id, vehicleId: inCatalog.vehicle.id }, 'customer')).order;
      await http('POST', `/api/payments/orders/${o.id}/reserve`, {}, 'customer', { 'Idempotency-Key': `acc-c2-${o.id}` });
      for (let i = 0; i < 20 && (await http('GET', `/api/orders/${o.id}`, null, 'customer')).order.status !== 'reserved'; i++) await sleep(150);
      const at = (minAgo) => new Date(Date.now() - minAgo * 60e3).toISOString();
      const items = [
        { id: uuid(), kind: 'status', orderId: o.id, capturedAt: at(30), payload: { action: 'accept' } },
        { id: uuid(), kind: 'status', orderId: o.id, capturedAt: at(25), payload: { action: 'arrive_loading' } },
        { id: uuid(), kind: 'photo', orderId: o.id, capturedAt: at(20), payload: { kind: 'weigh', data_base64: uniqueJpeg() } },
        { id: uuid(), kind: 'gps', orderId: o.id, capturedAt: at(20), payload: { points: zoneVisit({ lat: o.from_lat, lon: o.from_lon }, Date.now() - 25 * 60e3, 20, { exit: false }) } },
      ];
      const r1 = await http('POST', '/api/driver/sync', { items }, 'carrier');
      const r2 = await http('POST', '/api/driver/sync', { items }, 'carrier');
      const okAll = r1.results.every((r) => r.result === 'ok');
      const dupAll = r2.results.every((r) => ['duplicate', 'ok'].includes(r.result)) && r2.results.some((r) => r.result === 'duplicate');
      const ord = (await http('GET', `/api/orders/${o.id}`, null, 'customer')).order;
      const tel = await t.db.many('SELECT type, captured_at, received_at, delayed FROM telemetry_events WHERE order_id = $1 ORDER BY captured_at', [o.id]);
      const photo = tel.find((x) => x.type === 'photo');
      check('API: офлайн-очередь (статусы, фото весовой, GPS) доотправлена, статус «На погрузке»', okAll && ord.status === 'loading', `ответы: ${r1.results.map((r) => r.result).join(', ')}; статус ${ord.statusLabel}`);
      check('API: сохранён таймстемп устройства (captured_at < received_at), повтор не дублирует', !!photo && photo.delayed === true && dupAll, photo ? `снято ${new Date(photo.captured_at).toISOString().slice(11, 16)}Z, получено ${new Date(photo.received_at).toISOString().slice(11, 16)}Z; повтор: ${r2.results.map((r) => r.result).join(', ')}` : 'фото не найдено');
    }

    // --- браузер: PWA водителя с настоящим отключением сети ---
    if (!env.browser) { check('браузер: PWA офлайн → доотправка', 'SKIP', env.browserSkip); return; }
    const { http, loginAs } = createHttp(t.base);
    await loginAs('customer', IDS.customer);
    const o2 = (await http('POST', '/api/orders', { fromCity: 'Екатеринбург', toCity: 'Челябинск', metalType: 'sheet', weightT: 10, driverUserId: IDS.carrier, vehicleId: '00000000-0000-4000-8000-0000000000e1' }, 'customer')).order;
    await http('POST', `/api/payments/orders/${o2.id}/reserve`, {}, 'customer', { 'Idempotency-Key': `acc-c2b-${o2.id}` });
    for (let i = 0; i < 20 && (await http('GET', `/api/orders/${o2.id}`, null, 'customer')).order.status !== 'reserved'; i++) await sleep(150);
    const ctx = await launchContext(env.browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, permissions: ['geolocation'], geolocation: { latitude: o2.from_lat, longitude: o2.from_lon, accuracy: 12 }, serviceWorkers: 'allow' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    try {
      await ctx.request.post(`${t.base}/api/auth/demo-login`, { data: { userId: IDS.carrier } });
      await page.goto(`${t.base}/driver/index.html#order/${o2.id}`, { waitUntil: 'networkidle' });
      const sw = await page.evaluate(async () => { try { await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(r, 4000))]); return !!navigator.serviceWorker.controller || !!(await navigator.serviceWorker.getRegistration()); } catch { return false; } });
      await page.getByRole('button', { name: 'Принять рейс' }).click();
      await page.waitForFunction(() => window.__rk?.S?.queue?.every((x) => x.state === 'done'), null, { timeout: 15000 });
      await page.getByRole('button', { name: 'На погрузке' }).waitFor({ timeout: 10000 });
      await ctx.setOffline(true);
      const offlineAt = Date.now();
      await page.getByRole('button', { name: 'На погрузке' }).click();
      const jpg = Buffer.from(uniqueJpeg(), 'base64');
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByTestId('photo-weigh').click()]);
      await chooser.setFiles({ name: 'weigh.jpg', mimeType: 'image/jpeg', buffer: jpg });
      await page.waitForFunction(() => window.__rk.S.queue.some((x) => x.kind === 'photo'), null, { timeout: 15000 });
      const queuedIds = await page.evaluate(() => window.__rk.S.queue.filter((x) => ['pending', 'sending', 'failed'].includes(x.state)).map((x) => x.id));
      const pending = queuedIds.length;
      const dbBefore = await t.db.one('SELECT count(*)::int AS n FROM telemetry_events WHERE client_event_id = ANY($1::uuid[])', [queuedIds]);
      await page.screenshot({ path: path.join(env.root, 'shots', 'acceptance-c2-offline-390.png') });
      await sleep(1500); // «долго без сети»
      await ctx.setOffline(false);
      await page.waitForFunction(() => window.__rk.S.queue.length > 0 && window.__rk.S.queue.every((x) => x.state === 'done' || x.state === 'rejected'), null, { timeout: 25000 });
      const rejected = await page.evaluate(() => window.__rk.S.queue.filter((x) => x.state === 'rejected').length);
      const tel = await t.db.many(`SELECT type, captured_at, received_at FROM telemetry_events WHERE order_id = $1 AND type IN ('photo','status') AND captured_at >= to_timestamp($2/1000.0) ORDER BY captured_at`, [o2.id, offlineAt - 1000]);
      const ord = (await http('GET', `/api/orders/${o2.id}`, null, 'customer')).order;
      const ph = tel.find((x) => x.type === 'photo');
      await page.screenshot({ path: path.join(env.root, 'shots', 'acceptance-c2-synced-390.png') });
      check('браузер: Service Worker PWA зарегистрирован', sw, sw ? 'да' : 'нет');
      check('браузер: без сети статус и фото весовой легли в IndexedDB-очередь, на сервер не ушли', pending >= 2 && dbBefore.n === 0, `в очереди ${pending}, на сервере ${dbBefore.n}`);
      check('браузер: сеть вернулась — очередь доотправлена сама, исходные таймстемпы сохранены', rejected === 0 && ord.status === 'loading' && !!ph && new Date(ph.received_at) - new Date(ph.captured_at) >= 1000, ph ? `статус ${ord.statusLabel}; фото снято ${new Date(ph.captured_at).toISOString().slice(11, 19)}Z, получено ${new Date(ph.received_at).toISOString().slice(11, 19)}Z` : 'фото не дошло');
      if (errors.length) check('браузер: без ошибок JS на странице', false, errors.slice(0, 3).join(' | '));
    } finally { await ctx.close(); }
  },
};

// ---------------------------------------------------------------- 3
const c3 = {
  id: 3,
  title: 'В карточке подписываются ЭТрН/УПД, пакет для 115-ФЗ скачивается одной кнопкой в ZIP',
  async run(env) {
    const { check, t } = env;
    const S = await mainScenario(env);
    const o = S.state.order;
    const card = await S.http('GET', `/api/edo/orders/${o.id}`, null, 'customer');
    const etrn = card.documents.find((d) => d.kind === 'etrn' && !d.superseded_by);
    const upd = card.documents.find((d) => d.kind === 'upd' && !d.superseded_by);
    const signedSteps = (etrn?.steps || []).filter((s) => s.signed).map((s) => s.step);
    check('ЭТрН: титулы Т1–Т4 подписаны (имитация УКЭП), оператор ЭПД — мок', etrn?.status === 'signed' && ['T1', 'T2', 'T3', 'T4'].every((s) => signedSteps.includes(s)), `статус ${etrn?.status}, титулы ${signedSteps.join(' ')}, оператор ${card.operator?.label}`);
    check('УПД подписан продавцом (перевозчик) и покупателем (заказчик)', upd?.status === 'signed', `статус ${upd?.status}`);
    const kinds = new Set(card.documents.filter((d) => !d.missing && d.id).map((d) => d.kind));
    check('единая карточка: договор, ЭТрН, УПД, счёт, отчёт агента, фото весовой', ['contract', 'etrn', 'upd', 'invoice', 'agent_report', 'weigh_photo'].every((k) => kinds.has(k)), [...kinds].join(', '));
    const verify = await S.http('GET', `/api/edo/orders/${o.id}/verify`, null, 'customer');
    check('целостность файлов и подписей (SHA-256)', verify.ok !== false, JSON.stringify(verify).slice(0, 120));
    const zip = await S.http('GET', `/api/edo/orders/${o.id}/package.zip`, null, 'customer');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-zip-'));
    const file = path.join(dir, 'paket.zip');
    fs.writeFileSync(file, zip);
    let unzipOk = false;
    let listing = '';
    try {
      execFileSync('unzip', ['-tq', file], { stdio: 'pipe' });
      unzipOk = true;
      listing = execFileSync('unzip', ['-Z1', file], { encoding: 'utf8' });
    } catch (e) { listing = String(e.stdout || e.message); }
    const has = (re) => listing.split('\n').some((l) => re.test(l));
    check('ZIP 115-ФЗ скачивается одним запросом и проходит unzip -t', zip.length > 1000 && unzipOk, `${(zip.length / 1024).toFixed(1)} КБ, файлов ${listing.trim().split('\n').length}`);
    check('в пакете: документы, подписи, GPS-лог, выписка KYC, manifest с SHA-256', has(/^documents\//) && has(/^signatures\//) && has(/^gps\/.*\.(csv|geojson)$/) && has(/^kyc\//) && has(/manifest\.json$/), listing.trim().split('\n').filter((l) => /\/$/.test(l) === false).slice(0, 8).join(', ') + '…');
    const vz = await t.api('POST', '/api/edo/verify-zip', { dataBase64: zip.toString('base64') }, (await t.login('customer')).token);
    check('загруженный пакет сверяется с manifest и реестром платформы', vz.status === 200 && vz.body.ok !== false, `HTTP ${vz.status}`);
    const carrierZip = await t.api('GET', `/api/edo/orders/${o.id}/package.zip`, null, (await t.login(IDS.carrier)).token);
    check('RBAC: перевозчик не скачивает пакет 115-ФЗ (403)', carrierZip.status === 403, `HTTP ${carrierZip.status}`);
    fs.rmSync(dir, { recursive: true, force: true });

    if (!env.browser) { check('браузер: кнопка «Скачать пакет 115-ФЗ (ZIP)» в карточке', 'SKIP', env.browserSkip); return; }
    const ctx = await launchContext(env.browser, { viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    const page = await ctx.newPage();
    try {
      await ctx.request.post(`${t.base}/api/auth/demo-login`, { data: { role: 'customer' } });
      await page.goto(`${t.base}/app/#/orders/${o.id}`, { waitUntil: 'networkidle' });
      const btn = page.getByRole('link', { name: /Скачать пакет 115-ФЗ/ }).or(page.getByRole('button', { name: /Скачать пакет 115-ФЗ/ })).first();
      await btn.waitFor({ timeout: 15000 });
      await btn.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(env.root, 'shots', 'acceptance-c3-card-1440.png'), fullPage: false });
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), btn.click()]);
      const p = await dl.path();
      const size = p ? fs.statSync(p).size : 0;
      check('браузер: одна кнопка в карточке рейса скачивает ZIP', size > 1000 && /\.zip$/i.test(dl.suggestedFilename()), `${dl.suggestedFilename()}, ${(size / 1024).toFixed(1)} КБ`);
    } finally { await ctx.close(); }
    // кнопками кабинета: резерв из панели оплаты и подпись Т1 из панели ЭДО
    const { http, loginAs } = createHttp(t.base);
    await loginAs('customer', IDS.customer); await loginAs('carrier', IDS.carrier);
    const o3 = (await http('POST', '/api/orders', { fromCity: 'Екатеринбург', toCity: 'Тюмень', metalType: 'rebar', weightT: 18, driverUserId: IDS.carrier, vehicleId: '00000000-0000-4000-8000-0000000000e1' }, 'customer')).order;
    const ctx2 = await launchContext(env.browser, { viewport: { width: 1440, height: 900 } });
    const pg2 = await ctx2.newPage();
    const errs = [];
    pg2.on('pageerror', (e) => errs.push(e.message));
    try {
      await ctx2.request.post(`${t.base}/api/auth/demo-login`, { data: { role: 'customer' } });
      await pg2.goto(`${t.base}/app/#/orders/${o3.id}`, { waitUntil: 'networkidle' });
      await pg2.locator('[data-pay="reserve"]').click({ timeout: 15000 });
      let st = 'created';
      for (let i = 0; i < 40 && st !== 'reserved'; i++) { await sleep(150); st = (await http('GET', `/api/orders/${o3.id}`, null, 'customer')).order.status; }
      check('браузер: резерв кнопкой панели «Оплата» в карточке рейса', st === 'reserved', `статус ${st}`);
      await http('POST', `/api/driver/orders/${o3.id}/status`, { action: 'accept', client_event_id: uuid(), captured_at: new Date().toISOString() }, 'carrier');
      let card3;
      for (let i = 0; i < 40; i++) { card3 = await http('GET', `/api/edo/orders/${o3.id}`, null, 'customer'); if (card3.documents.some((d) => d.kind === 'etrn' && d.id)) break; await sleep(200); }
      await pg2.reload({ waitUntil: 'networkidle' });
      const signBtn = pg2.locator('.edo-doc[data-id] [data-act="sign"][data-step="T1"]').first();
      await signBtn.waitFor({ timeout: 15000 });
      await signBtn.scrollIntoViewIfNeeded();
      await signBtn.click();
      let etrnSt = '';
      for (let i = 0; i < 40; i++) { card3 = await http('GET', `/api/edo/orders/${o3.id}`, null, 'customer'); etrnSt = card3.documents.find((d) => d.kind === 'etrn' && d.id)?.status; if (etrnSt && etrnSt !== 'draft') break; await sleep(200); }
      await pg2.screenshot({ path: path.join(env.root, 'shots', 'acceptance-c3-sign-1440.png') });
      const t1 = card3.documents.find((d) => d.kind === 'etrn' && d.id)?.steps?.find((x) => x.step === 'T1');
      check('браузер: «Подписать Т1» в карточке рейса — титул подписан (имитация УКЭП)', etrnSt === 'sent' && t1?.signed === true, `ЭТрН: ${etrnSt}, Т1 ${t1?.signed ? 'подписан' : 'нет'}${errs.length ? '; ошибки JS: ' + errs.slice(0, 2).join(' | ') : ''}`);
    } finally { await ctx2.close(); }
  },
};

// ---------------------------------------------------------------- 4
const c4 = {
  id: 4,
  title: 'Хэш сделки пишется в реестр DLT (Fabric — через LedgerAdapter), тестовый платёж расщепляется через номинальный счёт',
  note: 'Сеть Hyperledger Fabric на стенде не поднята (нет Docker): запись идёт в локальную реализацию LedgerAdapter с узлом наблюдателя; chaincode на Go — каркас (chaincode/).',
  async run(env) {
    const { check, t } = env;
    const S = await mainScenario(env);
    const o = S.state.order;
    const obs = await t.login('observer');
    const d = await t.api('GET', `/api/dlt/orders/${o.id}`, null, obs.token);
    const blocks = d.body.blocks || [];
    const card = await S.http('GET', `/api/edo/orders/${o.id}`, null, 'customer');
    const docHash = (k) => card.documents.find((x) => x.kind === k && !x.superseded_by && x.id)?.sha256;
    const anchored = d.body.state?.doc_hashes || {};
    check('в реестр записаны SHA-256 ЭТрН, УПД и фото весовой — совпадают с карточкой ЭДО', anchored.etrn === docHash('etrn') && anchored.upd === docHash('upd') && !!anchored.weight_photo && anchored.weight_photo === docHash('weigh_photo'), `etrn ${String(anchored.etrn).slice(0, 10)}…, upd ${String(anchored.upd).slice(0, 10)}…, весы ${String(anchored.weight_photo).slice(0, 10)}…`);
    check('смарт-контракт проверил хэши и формулу (фрахт + простой − штраф) → PaymentAuthorized', !!d.body.state?.authorization, d.body.state?.authorization ? `сумма ${rub(d.body.state.authorization.amount_kop ?? d.body.state.authorization.amountKop ?? 0)}` : JSON.stringify(d.body.contract_preview?.reasons || []));
    check('узел наблюдателя хранит копию: все блоки рейса совпадают', blocks.length > 0 && blocks.every((b) => b.replica_match === true), `${blocks.length} блоков`);
    const integ = await t.api('GET', '/api/dlt/integrity', null, obs.token);
    check('целостность всей цепочки (хэши, подписи, реплика)', integ.status === 200 && integ.body.ok !== false, JSON.stringify(integ.body).slice(0, 140));

    // ПДн: ни одно значение из таблиц людей/организаций/машин не встречается в реестре
    const all = await t.api('GET', '/api/dlt/blocks?limit=500', null, obs.token);
    const text = JSON.stringify(all.body.blocks || []);
    const pii = [];
    for (const r of await t.db.many(`SELECT full_name AS v FROM users UNION SELECT phone FROM users WHERE phone IS NOT NULL UNION SELECT inn FROM organizations UNION SELECT name FROM organizations UNION SELECT reg_number FROM vehicles WHERE reg_number IS NOT NULL UNION SELECT sts_number FROM vehicles WHERE sts_number IS NOT NULL UNION SELECT bank_account FROM organizations WHERE bank_account IS NOT NULL`)) {
      const v = String(r.v || '').trim();
      if (v.length >= 6 && text.includes(v)) pii.push(v.slice(0, 4) + '…');
      const surname = v.split(/[\s(]/)[0];
      if (/^[А-ЯЁ][а-яё]{3,}$/.test(surname) && new RegExp(`(^|[^А-Яа-яЁё])${surname}([^А-Яа-яЁё]|$)`).test(text)) pii.push(surname.slice(0, 3) + '…');
    }
    const keys = new Set();
    for (const b of all.body.blocks || []) Object.keys(b.record || {}).forEach((k) => keys.add(k));
    check('в реестре нет ПДн: ФИО, телефонов, ИНН, наименований, госномеров, СТС, счетов', pii.length === 0, pii.length ? `найдено: ${pii.join(', ')}` : `проверено ${(all.body.blocks || []).length} блоков; поля: ${[...keys].sort().join(', ')}`);
    const pushPii = await t.api('POST', '/api/dlt/records', { kind: 'status', order_id: o.id, status: 'paid', at: new Date().toISOString(), driver_phone: '+79000002001' }, (await t.login('admin')).token);
    check('запись с ПДн отклоняется валидатором реестра', pushPii.status >= 400, `HTTP ${pushPii.status}`);
    const obsOrders = await t.api('GET', `/api/orders/${o.id}`, null, obs.token);
    check('RBAC: наблюдатель видит только реестр (карточка рейса — 403)', obsOrders.status === 403, `HTTP ${obsOrders.status}`);

    // Платёж
    const pay = await S.http('GET', `/api/payments/orders/${o.id}`, null, 'customer');
    const legs = pay.legs || [];
    const carrierLeg = legs.find((l) => l.kind === 'carrier');
    const platformLeg = legs.find((l) => l.kind === 'platform');
    const ord = (await S.http('GET', `/api/orders/${o.id}`, null, 'customer')).order;
    check('резерв 100% фрахта (+комиссия) на номинальном счёте до выезда', !!legs.find((l) => l.kind === 'reserve' && l.status === 'done') && !!ord.reserved_at && ord.reserved_at < ord.loading_started_at, `удержано ${rub(pay.heldKop)}`);
    check('расщепление после выгрузки: перевозчику на р/с ИП/ООО + комиссия на р/с ООО', ord.status === 'paid' && carrierLeg?.status === 'done' && platformLeg?.status === 'done', `перевозчику ${rub(carrierLeg?.amountKop || 0)} (${carrierLeg?.recipient?.account?.slice(0, 5) || '—'}…), комиссия ${rub(platformLeg?.amountKop || 0)}`);
    check('итог = фрахт + простой − штраф; комиссия по тарифу', carrierLeg?.amountKop === ord.freight_kop + ord.downtime_kop - ord.penalty_kop && ord.downtime_kop > 0, `${rub(ord.freight_kop)} + ${rub(ord.downtime_kop)} простоя (${ord.downtime_billable_minutes} мин сверх 4 ч) − ${rub(ord.penalty_kop)}`);
    check('idempotency_key: повтор резерва не списал второй раз', S.state.replay.first && S.state.replay.first === S.state.replay.second && legs.filter((l) => l.kind === 'reserve').length === 1, `операция ${S.state.replay.first}, ног резерва ${legs.filter((l) => l.kind === 'reserve').length}`);
    const adm = await t.login('admin');
    const fresh = (await S.http('POST', '/api/orders', { fromCity: 'Екатеринбург', toCity: 'Тюмень', metalType: 'sheet', weightT: 5, driverUserId: IDS.carrier, vehicleId: '00000000-0000-4000-8000-0000000000e1' }, 'customer')).order;
    const card16 = await t.api('POST', `/api/payments/orders/${fresh.id}/carrier`, { carrier: { legalForm: 'IP', inn: '006600400178', account: '2200000000000004', bik: DEMO_BIK, name: 'карта физлица' } }, adm.token);
    const fiz = await t.api('POST', `/api/payments/orders/${fresh.id}/carrier`, { carrier: { legalForm: 'IP', inn: '006600400178', account: makeAccount(DEMO_BIK, '40817', '00000000077'), bik: DEMO_BIK, name: 'счёт физлица' } }, adm.token);
    check('выплаты на карты/счета физлиц запрещены (422)', card16.status === 422 && fiz.status === 422, `карта: ${card16.status} ${card16.body.code || ''}, 40817: ${fiz.status} ${fiz.body.code || ''}`);

    // Автоакцепт 24 ч: второй рейс до выгрузки + все документы, заказчик молчит
    const auto = await autoAcceptFlow(env);
    check('автоакцепт через 24 ч без спора (сдвиг часов сервера)', auto.ok, auto.detail);

    // chaincode Go
    const ccDir = path.join(env.root, 'chaincode');
    const goFiles = fs.existsSync(ccDir) ? execFileSync('find', [ccDir, '-name', '*.go'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean) : [];
    check('каркас chaincode на Go для Fabric 2.5 присутствует', goFiles.length > 0, `${goFiles.length} файлов .go`);
    let goOk = 'SKIP';
    let goOut = 'go не установлен';
    try { execFileSync('go', ['version'], { stdio: 'pipe' }); } catch { goOk = 'SKIP'; }
    if (goFiles.length) {
      try {
        goOut = execFileSync('go', ['test', './...'], { cwd: path.join(ccDir, 'reiskontrol'), encoding: 'utf8', stdio: 'pipe', timeout: 180000 }).trim().split('\n').join('; ');
        goOk = true;
        try { goOut += '; ' + execFileSync('go', ['test', './...'], { cwd: path.join(ccDir, 'reiskontrol', 'logic'), encoding: 'utf8', stdio: 'pipe', timeout: 120000 }).trim().split('\n').join('; '); } catch (e) { goOk = false; goOut += `; logic: ${String(e.stdout || e.message).slice(0, 200)}`; }
      } catch (e) { if (!/ENOENT/.test(e.message)) { goOk = false; goOut = String(e.stdout || e.stderr || e.message).slice(0, 300); } }
    }
    check('chaincode: go test (MockStub + общие тест-векторы формулы с JS)', goOk, goOut);
  },
};

async function autoAcceptFlow(env) {
  const { t } = env;
  const { http, loginAs } = createHttp(t.base);
  const S = createScenario({ http, loginAs, sandbox: null });
  await S.init();
  const h = S.helpers;
  const r = await http('POST', '/api/orders', { fromCity: 'Курган', toCity: 'Екатеринбург', metalType: 'beam', weightT: 15, driverUserId: IDS.carrier, vehicleId: '00000000-0000-4000-8000-0000000000e1' }, 'customer');
  S.state.order = r.order;
  const o = r.order;
  await http('POST', `/api/payments/orders/${o.id}/reserve`, {}, 'customer', { 'Idempotency-Key': `acc-auto-${o.id}` });
  await h.waitStatus('reserved');
  await h.driverStatus('accept'); await h.waitStatus('assigned'); await h.waitDocs(['contract', 'etrn']);
  await h.driverStatus('arrive_loading');
  await h.gps(zoneVisit({ lat: o.from_lat, lon: o.from_lon }, Date.now() - 4 * 3600e3, 90));
  await http('POST', '/api/driver/sync', { items: [{ id: uuid(), kind: 'photo', orderId: o.id, capturedAt: new Date(Date.now() - 3 * 3600e3).toISOString(), payload: { kind: 'weigh', data_base64: uniqueJpeg() } }] }, 'carrier');
  await h.signAll('customer', ['contract', 'etrn'], { steps: ['customer', 'T1'] }); await h.signAll('carrier', ['contract', 'etrn'], { steps: ['carrier', 'T2'] });
  await h.driverStatus('depart'); await h.waitStatus('in_transit');
  await h.gps(zoneVisit({ lat: o.to_lat, lon: o.to_lon }, Date.now() - 60 * 60e3, 50));
  await h.driverStatus('unload'); await h.waitStatus('unloaded'); await h.waitDocs(['upd']);
  await h.signAll('carrier', ['etrn', 'upd', 'invoice']); await h.signAll('customer', ['etrn', 'upd']);
  const before = (await http('GET', `/api/orders/${o.id}`, null, 'customer')).order;
  await http('POST', '/api/payments/tick', {}, 'admin');
  const stillUnloaded = (await http('GET', `/api/orders/${o.id}`, null, 'customer')).order.status === 'unloaded';
  await http('POST', '/api/dev/clock', { advanceMinutes: 24 * 60 + 5 }, 'admin');
  await http('POST', '/api/payments/tick', {}, 'admin');
  const after = await h.waitStatus('paid', 'customer', 8000);
  await http('POST', '/api/dev/clock', { reset: true }, 'admin');
  const pay = await http('GET', `/api/payments/orders/${o.id}`, null, 'customer');
  return { ok: stillUnloaded && after.status === 'paid' && /auto/.test(String(pay.acceptMode || '')), detail: `до 24 ч: ${stillUnloaded ? 'ждёт' : 'нет'}; через 24 ч 05 мин: ${after.statusLabel}, режим приёмки ${pay.acceptMode}; автоакцепт был назначен на ${before.auto_accept_at}` };
}

// ---------------------------------------------------------------- 5
const c5 = {
  id: 5,
  title: 'При имитации сбоя > 4 ч арбитр закрывает рейс вручную с комиссией 0%',
  async run(env) {
    const { check, t } = env;
    const { http, loginAs } = createHttp(t.base);
    const S = createScenario({ http, loginAs, sandbox: null });
    await S.init();
    const f = await S.flows.fallbackClose();
    check('рейс доведён до «Выгружен», банк недоступен', !!f.orderId, f.number || f.error);
    check('при сбое < 4 ч рубильник не включается', f.earlyAttempt && f.earlyAttempt !== 'allowed', String(f.earlyAttempt));
    check('сбой API банка > 4 ч зафиксирован SLA-таймером', f.outageMinutes > 240, `${f.outageMinutes} мин`);
    const legs = f.closed?.legs || f.closed?.payment?.legs || [];
    const ord0 = f.order || {};
    const pay = await http('GET', `/api/payments/orders/${f.orderId}`, null, 'admin');
    const allLegs = pay.legs || legs;
    const platform = allLegs.filter((l) => l.kind === 'platform' || /platform|commission/.test(l.kind));
    const commission = platform.reduce((s, l) => s + (l.amountKop || 0), 0);
    check('арбитр закрыл рейс вручную: «Оплачено», closed_manually', f.ok, `статус ${f.order?.statusLabel}, причина: ${f.order?.manual_reason || '—'}`);
    check('комиссия платформы = 0% (0 ₽), выплата перевозчику — ручная платёжка', commission === 0 && allLegs.some((l) => l.status === 'manual'), `комиссия ${rub(commission)}, ноги: ${allLegs.map((l) => `${l.kind}:${l.status}`).join(', ')}`);
    const closures = await http('GET', '/api/payments/closures', null, 'admin');
    const rec = (closures.items || []).find((x) => (x.orderId || x.order_id) === f.orderId);
    check('ручное закрытие в журнале: кто, когда, почему, длительность сбоя', !!rec, rec ? JSON.stringify(rec).slice(0, 160) : 'нет записи');
    const cust = await t.login('customer');
    const denied = await t.api('POST', `/api/payments/orders/${f.orderId}/manual-close`, { reason: 'x' }, cust.token);
    check('RBAC: заказчик не может закрыть рейс вручную (403)', denied.status === 403, `HTTP ${denied.status}`);
  },
};

export const CRITERIA = [c1, c2, c3, c4, c5];
