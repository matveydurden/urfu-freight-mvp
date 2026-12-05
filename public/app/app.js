// Кабинет ядра: вход, список рейсов по роли, карточка рейса с панелями модулей.
import { api, get, post, esc, rub, dt, hm, toast, me, BODY, STATUS_FLOW, STATUS_LABEL, STATUS_CHIP } from '/ui/api.js';
import { renderShell } from '/ui/shell.js';
import { ROLE_LABELS } from '/ui/nav.js';

const view = document.getElementById('view');
const top = document.getElementById('top');
const PANEL_MODULES = ['pricing', 'driver', 'edo', 'payments', 'dlt'];
const METALS = { rebar: 'Арматура', sheet: 'Лист', coil: 'Рулонная сталь', pipe: 'Трубы', beam: 'Балка, швеллер', profile: 'Уголок, профтруба', wire: 'Катанка, проволока' };
const metal = (m) => METALS[m] || m;
let user = null;

async function route() {
  user = await me(true);
  await renderShell(top, { user });
  const [path, qs] = (location.hash.slice(1) || '/orders').split('?');
  const params = new URLSearchParams(qs || '');
  if (!user && path !== '/login') { location.hash = `#/login?next=${encodeURIComponent(location.hash)}`; return; }
  if (path === '/login') return renderLogin(params.get('next'));
  if (user.role === 'observer') { location.href = '/dlt/'; return; }
  const m = path.match(/^\/orders\/([0-9a-f-]{36})$/);
  if (m) return renderOrder(m[1]);
  return renderOrders();
}
window.addEventListener('hashchange', route);
route();

// ---------------- вход ----------------
async function renderLogin(next) {
  if (user) { goNext(next); return; }
  view.innerHTML = `<div class="login">
    <section class="login-intro">
      <p class="kicker">Вход в кабинет</p>
      <h1>Рейс за 5 минут — от вилки цены до денег на р/с</h1>
      <p class="muted">Выберите демо-роль — права проверяет сервер, а не интерфейс. Или войдите по телефону: код придёт в Telegram-бот (в демо — показывается здесь).</p>
      <div class="role-grid" id="demoUsers"><div class="empty">Загрузка…</div></div>
    </section>
    <section class="card login-phone">
      <h2>Вход по телефону</h2>
      <form class="form" id="otpForm">
        <label class="field"><span>Телефон</span><input name="phone" inputmode="tel" autocomplete="tel" placeholder="+7 900 000-10-01" required /></label>
        <label class="field hidden" id="codeField"><span>Код из сообщения</span><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" /></label>
        <p class="small muted hidden" id="devCode"></p>
        <button class="btn btn-ink" type="submit" id="otpBtn">Получить код</button>
      </form>
      <p class="small muted" style="margin-top:14px">Нет аккаунта? Перевозчик регистрируется бесплатно: <a href="/onboarding/index.html">регистрация и проверка ИНН/СТС</a>.</p>
    </section>
  </div>`;
  try {
    const { users } = await get('/api/auth/demo-users');
    document.getElementById('demoUsers').innerHTML = users.map((u) => `
      <button class="role-card" data-user="${u.id}">
        <span class="rk-ava ${u.role}">${esc(u.fullName.trim()[0])}</span>
        <span><small>${esc(u.roleLabel)}</small><b>${esc(u.fullName.replace(/\s*\(.*\)$/, ''))}</b><em>${esc(u.org || '')}</em></span>
      </button>`).join('');
    view.querySelectorAll('[data-user]').forEach((b) => b.addEventListener('click', async () => {
      await post('/api/auth/demo-login', { userId: b.dataset.user });
      user = await me(true);
      goNext(next);
    }));
  } catch (e) {
    document.getElementById('demoUsers').innerHTML = `<div class="notice warn">Демо-вход выключен (DEMO_MODE=0). Используйте вход по телефону.</div>`;
  }
  const form = document.getElementById('otpForm');
  let stage = 'phone';
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    try {
      if (stage === 'phone') {
        const r = await post('/api/auth/otp/request', { phone: fd.get('phone') });
        stage = 'code';
        document.getElementById('codeField').classList.remove('hidden');
        document.getElementById('otpBtn').textContent = 'Войти';
        if (r.devCode) { const d = document.getElementById('devCode'); d.classList.remove('hidden'); d.textContent = `Демо: код ${r.devCode} (в бою — в Telegram/SMS)`; }
      } else {
        const r = await post('/api/auth/otp/verify', { phone: fd.get('phone'), code: fd.get('code') });
        if (!r.registered) { location.href = `/onboarding/index.html?phoneToken=${encodeURIComponent(r.phoneToken)}`; return; }
        user = await me(true);
        goNext(next);
      }
    } catch (err) { toast(err.message, 'bad'); }
  });
}

function goNext(next) {
  if (next && next.startsWith('#')) { location.hash = next; return; }
  if (next && next.startsWith('/')) { location.href = next; return; }
  const home = { customer: '#/orders', carrier: '/driver/', admin: '#/orders', observer: '/dlt/' }[user.role];
  if (home.startsWith('#')) { location.hash = home; route(); } else location.href = home;
}

// ---------------- список рейсов ----------------
async function renderOrders() {
  view.innerHTML = `<div class="page-head"><div><p class="kicker">${esc(ROLE_LABELS[user.role])}</p><h1>${user.role === 'admin' ? 'Все рейсы' : user.role === 'carrier' ? 'Мои рейсы' : 'Рейсы'}</h1>
    <p>${user.role === 'customer' ? 'Заявка с вилкой цены и выбором водителя — за 5 минут. Деньги резервируются на номинальном счёте и уходят перевозчику после выгрузки.' : user.role === 'carrier' ? 'Рейсы, предложенные и назначенные вам. Исполнение — в приложении водителя (работает без сети).' : 'Модерация, споры и ручной fallback при сбое внешних API дольше 4 часов.'}</p></div>
    <div class="btn-row">${user.role === 'customer' ? '<a class="btn btn-primary" href="/pricing/order.html">+ Новая заявка</a>' : ''}${user.role === 'carrier' ? '<a class="btn btn-primary" href="/driver/">Открыть приложение водителя</a>' : ''}</div></div>
    <div class="seg" id="filter" role="group" aria-label="Фильтр статуса">
      ${[['', 'Все'], ['created,reserved,assigned', 'Новые'], ['loading,in_transit', 'В работе'], ['unloaded,dispute', 'Ждут закрытия'], ['paid,cancelled', 'Закрытые']].map(([v, l], i) => `<button data-f="${v}" aria-pressed="${i === 0}">${l}</button>`).join('')}
    </div>
    <div id="list" style="margin-top:14px"><div class="empty">Загрузка…</div></div>`;
  const load = async (status = '') => {
    const { orders } = await get(`/api/orders${status ? `?status=${status}` : ''}`);
    const list = document.getElementById('list');
    if (!orders.length) { list.innerHTML = `<div class="empty">Рейсов пока нет.${user.role === 'customer' ? ' <a href="/pricing/order.html">Создать первую заявку</a>' : ''}</div>`; return; }
    list.innerHTML = `<div class="order-cards">${orders.map(orderCard).join('')}</div>`;
  };
  view.querySelectorAll('#filter button').forEach((b) => b.addEventListener('click', () => {
    view.querySelectorAll('#filter button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    load(b.dataset.f).catch((e) => toast(e.message, 'bad'));
  }));
  await load().catch((e) => toast(e.message, 'bad'));
}

function orderCard(o) {
  return `<a class="order-card" href="#/orders/${o.id}">
    <div class="oc-top"><span class="chip mono">${esc(o.number)}</span><span class="chip ${STATUS_CHIP[o.status]}">${esc(o.statusLabel)}</span></div>
    <div class="oc-route"><b>${esc(o.from_city)}</b><span class="oc-arrow">→</span><b>${esc(o.to_city)}</b></div>
    <div class="oc-meta">${esc([metal(o.metal_type), o.cargo_weight_t ? `${o.cargo_weight_t} т` : '', o.body_type ? `${BODY[o.body_type]} ${o.length_m ? String(o.length_m).replace('.', ',') + ' м' : ''}` : ''].filter(Boolean).join(' · '))}</div>
    <div class="oc-bottom"><span>${rub(o.total_kop || o.freight_kop)}</span><span class="muted small">${dt(o.created_at)}</span></div>
  </a>`;
}

// ---------------- карточка рейса ----------------
async function renderOrder(id) {
  let data;
  try { data = await get(`/api/orders/${id}`); } catch (e) { view.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; return; }
  const o = data.order;
  const idx = STATUS_FLOW.indexOf(o.status);
  const stepsHtml = STATUS_FLOW.map((s, i) => {
    let cls = '';
    if (o.status === 'dispute') cls = i <= STATUS_FLOW.indexOf('unloaded') && o.unloaded_at ? 'done' : i < 5 ? 'done' : '';
    else if (o.status === 'cancelled') cls = '';
    else cls = i < idx ? 'done' : i === idx ? 'cur' : '';
    return `<li class="${cls}">${esc(STATUS_LABEL[s])}</li>`;
  }).join('');
  const downtime = (o.loading_downtime_minutes || 0) + (o.unloading_downtime_minutes || 0);
  view.innerHTML = `
    <a class="btn btn-ghost btn-sm" href="#/orders">← К рейсам</a>
    <section class="card order-head" style="margin-top:12px">
      <div class="card-head">
        <div><div class="btn-row" style="margin-bottom:8px"><span class="chip mono">${esc(o.number)}</span><span class="chip ${STATUS_CHIP[o.status]}">${esc(o.statusLabel)}</span>${o.closed_manually ? '<span class="chip bad">Закрыт вручную (fallback)</span>' : ''}${o.sandbox ? '<span class="chip warn">Песочница «Показа»</span>' : ''}</div>
          <h1 class="oh-route">${esc(o.from_city)} <span>→</span> ${esc(o.to_city)}</h1>
          <p class="muted" style="margin:0">${esc([metal(o.metal_type), o.cargo_weight_t ? `${o.cargo_weight_t} т` : '', o.body_type ? `${BODY[o.body_type]} ${String(o.length_m || '').replace('.', ',')} м${o.need_koniki ? ', коники' : ''}` : '', o.distance_km ? `${o.distance_km} км` : ''].filter(Boolean).join(' · '))}</p>
        </div>
        <div class="btn-row" id="coreActions"></div>
      </div>
      <ol class="steps">${stepsHtml}</ol>
      ${o.status === 'dispute' ? '<div class="notice bad" style="margin-top:14px">Открыт спор — деньги удерживаются на номинальном счёте до решения арбитра.</div>' : ''}
      <div class="grid-4" style="margin-top:16px">
        <div class="stat"><small>Фрахт</small><b>${rub(o.freight_kop)}</b>${o.price_min_kop ? `<span>вилка ${rub(o.price_min_kop)} – ${rub(o.price_max_kop)}</span>` : ''}</div>
        <div class="stat"><small>Простой сверх ${hm(o.downtime_norm_minutes)}</small><b>${rub(o.downtime_kop)}</b><span>${o.downtime_billable_minutes ? `${hm(o.downtime_billable_minutes)} к оплате` : `стоянка ${hm(downtime)}`}</span></div>
        ${o.commission_kop !== undefined ? `<div class="stat"><small>Комиссия · ${esc({ start: 'Старт', business: 'Бизнес', corp: 'Корп' }[o.tariff] || '')}</small><b>${rub(o.closed_manually ? 0 : o.commission_kop)}</b><span>${o.closed_manually ? 'ручной режим: 0%' : `${(o.commission_bp / 100).toString().replace('.', ',')}% ${o.total_kop ? 'от итога перевозчику' : 'от фрахта'}`}</span></div>` : `<div class="stat"><small>Штраф</small><b>${rub(o.penalty_kop)}</b><span>по решению арбитра</span></div>`}
        <div class="stat"><small>Итог перевозчику</small><b>${rub(o.total_kop ?? (o.freight_kop + (o.downtime_kop || 0) - (o.penalty_kop || 0)))}</b><span>фрахт + простой − штраф</span></div>
      </div>
    </section>
    <div class="order-grid">
      <div class="order-main" id="panels"></div>
      <aside class="order-side">
        <section class="card"><h3>Маршрут и сроки</h3>
          <dl class="kv">
            <dt>Погрузка</dt><dd>${esc(o.from_city)}${o.from_address ? `, ${esc(o.from_address)}` : ''}<br><span class="muted small">${o.loading_at ? dt(o.loading_at) : 'дата не задана'}</span></dd>
            <dt>Выгрузка</dt><dd>${esc(o.to_city)}${o.to_address ? `, ${esc(o.to_address)}` : ''}</dd>
            <dt>Геозоны</dt><dd>радиус ${o.geofence_radius_m} м, таймер простоя автоматически</dd>
            <dt>Автоакцепт</dt><dd>${o.auto_accept_at ? dt(o.auto_accept_at) : 'после выгрузки + 24–48 ч'}</dd>
          </dl>
        </section>
        <section class="card"><h3>История статусов</h3>
          <ol class="hist">${data.history.map((h) => `<li><b>${esc(STATUS_LABEL[h.to_status] || h.to_status)}</b><span class="muted small">${dt(h.at)} · ${esc(ROLE_LABELS[h.actor_role] || (h.actor_role === 'system' ? 'система' : h.actor_role))}</span>${h.reason ? `<em>${esc(h.reason)}</em>` : ''}</li>`).join('')}</ol>
        </section>
        <section class="card"><h3>Документы рейса</h3>
          ${data.documents.length ? `<ul class="docs">${data.documents.map((d) => `<li><span>${esc(d.title)}</span><span class="chip ${d.status === 'signed' ? 'ok' : d.status === 'partially_signed' ? 'warn' : ''}">${esc(docStatus(d.status))}</span></li>`).join('')}</ul>` : '<p class="muted small">Документы появятся после назначения водителя (договор, ЭТрН, УПД, счёт, отчёт агента, фото весовой).</p>'}
        </section>
      </aside>
    </div>`;
  renderCoreActions(o);
  await mountPanels(o);
}

const docStatus = (s) => ({ draft: 'черновик', sent: 'отправлен', partially_signed: 'частично подписан', signed: 'подписан', rejected: 'отклонён', uploaded: 'загружен' }[s] || s);

function renderCoreActions(o) {
  const box = document.getElementById('coreActions');
  const acts = [];
  if (user.role === 'carrier' && o.allowedNext.includes('assigned')) acts.push(['assigned', 'Принять рейс', 'btn-primary']);
  if (o.allowedNext.includes('dispute') && user.role !== 'admin') acts.push(['dispute', 'Открыть спор', 'btn-ghost']);
  if (o.allowedNext.includes('cancelled') && ['created', 'reserved'].includes(o.status)) acts.push(['cancelled', 'Отменить', 'btn-ghost']);
  box.insertAdjacentHTML('beforeend', `<a class="btn btn-ghost btn-sm" href="/dlt/?order=${o.id}">Реестр DLT</a>`);
  if (user.role === 'carrier' && ['assigned', 'loading', 'in_transit'].includes(o.status)) box.insertAdjacentHTML('beforeend', `<a class="btn btn-primary" href="/driver/#/order/${o.id}">Исполнять в приложении</a>`);
  for (const [to, label, cls] of acts) {
    const b = document.createElement('button');
    b.className = `btn ${cls}`;
    b.textContent = label;
    b.addEventListener('click', async () => {
      const reason = to === 'dispute' ? prompt('Причина спора') : to === 'cancelled' ? 'Отмена заказчиком' : '';
      if (to === 'dispute' && !reason) return;
      try { await post(`/api/orders/${o.id}/transition`, { to, reason }); toast('Готово', 'ok'); renderOrder(o.id); } catch (e) { toast(e.message, 'bad'); }
    });
    box.append(b);
  }
}

async function mountPanels(o) {
  const host = document.getElementById('panels');
  const ctx = { order: o, user, api, refresh: () => renderOrder(o.id) };
  let mounted = 0;
  for (const name of PANEL_MODULES) {
    let mod;
    try { mod = await import(`/${name}/order-panel.mjs`); } catch { continue; }
    if (typeof mod.mount !== 'function') continue;
    const el = document.createElement('section');
    el.className = `card panel panel-${name}`;
    host.append(el);
    try {
      await mod.mount(el, ctx); mounted++;
      // панель со своей карточкой — убираем внешнюю рамку, чтобы не было «карточки в карточке»
      const first = el.firstElementChild;
      if (el.children.length === 1 && first && (first.classList.contains('card') || getComputedStyle(first).borderTopWidth !== '0px')) el.classList.add('bare');
    } catch (e) { el.innerHTML = `<div class="notice bad">Панель «${esc(name)}»: ${esc(e.message)}</div>`; }
  }
  if (!mounted) host.innerHTML = '<div class="empty">Панели модулей (документы ЭДО, платежи, реестр DLT) подключаются автоматически, когда модули установлены.</div>';
}
