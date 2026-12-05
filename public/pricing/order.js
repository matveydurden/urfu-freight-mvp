// Мастер заявки в 3 шага (цель — заявка с выбранным водителем за ≤ 5 минут):
// 1) маршрут и груз → вилка; 2) подбор водителя (ранжирование); 3) ставка в вилке, тариф, создание (POST /api/orders ядра).
import { get, post, esc, rub, toast, me } from '/ui/api.js';
import { dictionaries, cityOptions, metalOptions, forkBlock, BODY, len, stars } from '/pricing/common.js';

const root = document.getElementById('root');
const qs = new URLSearchParams(location.search);
const S = { step: 1, startedAt: new Date(), input: null, quote: null, candidates: [], pick: null, freight: null, tariff: 'start', dict: null, order: null };
let timerId;

const elapsed = () => Math.floor((Date.now() - S.startedAt.getTime()) / 1000);
const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

async function init() {
  const user = await me();
  if (!user) return;
  if (user.role !== 'customer') {
    root.innerHTML = `<div class="notice warn">Заявки создаёт заказчик. Войдите как заказчик (в демо — «Ольга Демидова»).</div>`;
    return;
  }
  S.dict = await dictionaries();
  const prof = await get('/api/onboarding/me').catch(() => null);
  S.tariff = prof?.org?.tariff || 'start';
  render();
  timerId = setInterval(() => {
    const t = root.querySelector('#timer');
    if (!t || S.order) return;
    t.textContent = `Время ${mmss(elapsed())}`;
    t.classList.toggle('late', elapsed() > 300);
  }, 1000);
}

function header() {
  const steps = ['Маршрут и груз', 'Водитель', 'Ставка и создание'];
  return `<div class="page-head"><div><p class="kicker">Модуль 2 · новая заявка</p><h1>Заявка и выбор водителя</h1>
      <p>Вилка цены считается автоматически, водители — только из каталога (согласие 152-ФЗ + модерация), лучшие по региону, кузову, тоннажу, рейтингу и проверкам.</p></div></div>
    <div class="wiz-head"><ol class="wiz-steps">${steps.map((s, i) => `<li class="${S.step === i + 1 ? 'cur' : S.step > i + 1 ? 'done' : ''}"><b>${S.step > i + 1 ? '✓' : i + 1}</b>${s}</li>`).join('')}</ol>
      <span class="timer" id="timer" title="Цель — не больше 5 минут">Время ${mmss(elapsed())}</span></div>`;
}

function render() {
  if (S.order) return renderDone();
  root.innerHTML = header() + `<div class="pr-layout"><div id="main"></div><div id="side"></div></div>`;
  ({ 1: step1, 2: step2, 3: step3 })[S.step]();
}

// ---------- шаг 1 ----------
function step1() {
  const d = S.dict;
  const i = S.input || { from_city: qs.get('from') || 'ekb', to_city: qs.get('to') || 'chel', metal: qs.get('metal') || 'rebar', weight_t: qs.get('w') || '20', body_type: qs.get('body') || '', length_m: qs.get('len') || '', need_koniki: false };
  root.querySelector('#main').innerHTML = `<form class="card form" id="f">
    <div class="pr-row">
      <label class="field"><span>Погрузка</span><select name="from_city">${cityOptions(d, i.from_city)}</select></label>
      <label class="field"><span>Выгрузка</span><select name="to_city">${cityOptions(d, i.to_city)}</select></label>
    </div>
    <div class="pr-row">
      <label class="field"><span>Металл</span><select name="metal">${metalOptions(d, i.metal)}</select></label>
      <label class="field"><span>Вес, т</span><input name="weight_t" inputmode="decimal" value="${esc(i.weight_t)}" /></label>
    </div>
    <div class="pr-row three">
      <label class="field"><span>Кузов</span><select name="body_type"><option value="">Любой подходящий</option>${Object.entries(d.bodies).map(([k, v]) => `<option value="${k}" ${k === i.body_type ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></label>
      <label class="field"><span>Длина</span><select name="length_m"><option value="">Авто</option>${d.lengths.map((l) => `<option value="${l}" ${String(l) === String(i.length_m) ? 'selected' : ''}>${len(l)}</option>`).join('')}</select></label>
      <label class="check" style="align-self:end"><input type="checkbox" name="need_koniki" ${i.need_koniki ? 'checked' : ''} /> <span>Коники</span></label>
    </div>
    <div class="btn-row"><button class="btn btn-primary btn-lg" type="submit" id="next1" disabled>Далее: водитель →</button></div>
  </form>`;
  const f = root.querySelector('#f');
  const read = () => ({ from_city: f.from_city.value, to_city: f.to_city.value, metal: f.metal.value, weight_t: f.weight_t.value, body_type: f.body_type.value, length_m: f.length_m.value, need_koniki: f.need_koniki.checked });
  const recalc = async () => {
    S.input = read();
    const side = root.querySelector('#side');
    try {
      S.quote = await post('/api/pricing/quote', { ...S.input, body_type: S.input.body_type || undefined, length_m: S.input.length_m || undefined });
      side.innerHTML = forkBlock(S.quote);
      root.querySelector('#next1').disabled = false;
    } catch (e) { side.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; root.querySelector('#next1').disabled = true; }
  };
  f.addEventListener('change', recalc);
  f.addEventListener('submit', (e) => { e.preventDefault(); if (S.quote) { S.step = 2; render(); } });
  recalc();
}

// ---------- шаг 2 ----------
async function step2() {
  const main = root.querySelector('#main');
  root.querySelector('#side').innerHTML = forkBlock(S.quote);
  main.innerHTML = '<div class="card"><div class="muted">Подбираем водителей…</div></div>';
  try {
    const r = await post('/api/pricing/match', { ...S.input, body_type: S.input.body_type || undefined, length_m: S.input.length_m || undefined, limit: 8 });
    S.candidates = r.candidates;
    S.quote = r.quote;
  } catch (e) { main.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; return; }
  if (!S.candidates.length) {
    main.innerHTML = `<div class="card"><div class="empty">Под эти требования в каталоге нет свободных машин. Попробуйте другой кузов или длину.</div><button class="btn btn-ghost" id="back">← Изменить</button></div>`;
    main.querySelector('#back').addEventListener('click', () => { S.step = 1; render(); });
    return;
  }
  if (!S.pick || !S.candidates.some((c) => c.org_id === S.pick.org_id)) S.pick = S.candidates[0];
  main.innerHTML = `<form class="card" id="f2"><div class="card-head"><h2>Подходящие водители</h2><span class="small muted">из каталога: ${r_total(S)}</span></div>
    ${S.candidates.map((c, i) => `<label class="cand"><span class="rank">${i + 1}</span>
      <span><b>${esc(c.name)}</b> ${stars(c.rating)}<div class="small muted">${esc(c.city || '')} · ${esc(BODY[c.vehicle.body_type])} ${len(c.vehicle.length_m)} · ${c.vehicle.capacity_t} т${c.vehicle.has_koniki ? ' · коники' : ''} · ${c.tax_regime === 'vat' ? 'с НДС' : 'без НДС'}</div>
        <div class="reasons">${c.reasons.map((x) => `<span>${esc(x)}</span>`).join('')}</div></span>
      <span class="score"><input type="radio" name="pick" value="${c.org_id}" ${c.org_id === S.pick.org_id ? 'checked' : ''} /><b>${Math.round(c.score)}</b><span class="meter"><i style="width:${Math.min(100, c.score)}%"></i></span></span></label>`).join('')}
    <div class="btn-row" style="margin-top:14px"><button class="btn btn-ghost" type="button" id="back">← Назад</button><button class="btn btn-primary btn-lg" type="submit">Далее: ставка →</button></div></form>`;
  const f = main.querySelector('#f2');
  f.addEventListener('change', () => { S.pick = S.candidates.find((c) => c.org_id === f.pick.value); });
  f.querySelector('#back').addEventListener('click', () => { S.step = 1; render(); });
  f.addEventListener('submit', (e) => { e.preventDefault(); S.step = 3; render(); });
}
const r_total = () => `${S.candidates.length}`;

// ---------- шаг 3 ----------
function step3() {
  const q = S.quote;
  const t = S.dict.tariffs.find((x) => x.code === S.tariff) || S.dict.tariffs[0];
  if (S.freight === null || S.freight < q.price_min_kop || S.freight > q.price_max_kop) S.freight = q.recommended_kop;
  const tomorrow = new Date(Date.now() + 86400e3);
  tomorrow.setHours(9, 0, 0, 0);
  const local = new Date(tomorrow.getTime() - tomorrow.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
  root.querySelector('#main').innerHTML = `<form class="card form" id="f3">
    <h2>Ставка и детали</h2>
    <label class="field"><span>Фрахт: <b id="fv">${rub(S.freight)}</b> (в пределах вилки)</span>
      <input class="price" type="range" name="freight" min="${q.price_min_kop}" max="${q.price_max_kop}" step="10000" value="${S.freight}" /></label>
    <dl class="kv2">
      <dt>Водитель</dt><dd>${esc(S.pick.name)} · ${esc(BODY[S.pick.vehicle.body_type])} ${len(S.pick.vehicle.length_m)}</dd>
      <dt>Тариф</dt><dd>«${esc(t.name)}» — ${(t.commission_bp / 100).toLocaleString('ru-RU')}%${t.monthly_fee_kop ? ` + ${rub(t.monthly_fee_kop)}/мес` : ''}</dd>
      <dt>Комиссия</dt><dd class="money" id="cv"></dd>
      <dt>Итого к резерву</dt><dd class="money" id="tv"></dd>
    </dl>
    <div class="pr-row">
      <label class="field"><span>Погрузка, дата и время</span><input type="datetime-local" name="loading_at" value="${local}" /></label>
      <span></span>
    </div>
    <div class="pr-row">
      <label class="field"><span>Адрес погрузки</span><input name="from_address" placeholder="склад, ул. …" maxlength="200" /></label>
      <label class="field"><span>Адрес выгрузки</span><input name="to_address" maxlength="200" /></label>
    </div>
    <div class="btn-row"><button class="btn btn-ghost" type="button" id="back">← Назад</button><button class="btn btn-primary btn-lg" type="submit" id="create">Создать заявку</button></div>
    <p class="small muted">После создания — «Резерв денег» на номинальном счёте, затем водитель подтверждает рейс.</p>
  </form>`;
  const f = root.querySelector('#f3');
  const upd = () => {
    S.freight = Number(f.freight.value);
    const c = Math.round((S.freight * t.commission_bp) / 10000);
    root.querySelector('#fv').textContent = rub(S.freight);
    root.querySelector('#cv').textContent = rub(c);
    root.querySelector('#tv').textContent = rub(S.freight + c);
    root.querySelector('#side').innerHTML = forkBlock(q, { freightKop: S.freight });
  };
  f.freight.addEventListener('input', upd);
  upd();
  f.querySelector('#back').addEventListener('click', () => { S.step = 2; render(); });
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = root.querySelector('#create');
    btn.disabled = true;
    try {
      const r = await post('/api/orders', {
        fromCity: S.input.from_city, toCity: S.input.to_city, metalType: S.input.metal, weightT: S.input.weight_t,
        bodyType: S.input.body_type || undefined, lengthM: S.input.length_m || undefined, needKoniki: S.input.need_koniki,
        freight_kop: S.freight, driverUserId: S.pick.vehicle.driver_user_id, vehicleId: S.pick.vehicle.id,
        loadingAt: f.loading_at.value ? new Date(f.loading_at.value).toISOString() : undefined,
        fromAddress: f.from_address.value || undefined, toAddress: f.to_address.value || undefined,
        draftStartedAt: S.startedAt.toISOString(),
      });
      S.order = r.order;
      S.doneIn = elapsed();
      clearInterval(timerId);
      render();
    } catch (err) { toast(err.message, 'bad'); btn.disabled = false; }
  });
}

function renderDone() {
  const o = S.order;
  const ok = S.doneIn <= 300;
  root.innerHTML = `<section class="card done-hero">
    <p class="kicker">Заявка ${esc(o.number)} создана</p>
    <div class="big">${mmss(S.doneIn)}</div>
    <p style="margin-top:10px">${ok ? '<span class="chip ok">уложились в 5 минут</span>' : '<span class="chip warn">дольше 5 минут</span>'} · ${esc(o.from_city)} → ${esc(o.to_city)} · ${rub(o.freight_kop)} · водитель выбран</p>
    <div class="btn-row" style="justify-content:center;margin-top:18px">
      <a class="btn btn-primary btn-lg" href="/app/#/orders/${o.id}">Открыть карточку рейса</a>
      <a class="btn btn-ghost btn-lg" href="/pricing/order.html">Ещё заявка</a></div>
  </section>`;
}

init().catch((e) => { root.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; });
