// Режим «Показ» v1: четыре стороны рейса на одном экране (заказчик, водитель, банк/номинальный счёт, наблюдатель DLT).
// Каждый шаг — настоящий запрос к API под сессией нужной роли (Bearer-токены демо-пользователей).
// Сценарий (шаги и снимок состояния) — в scenario.mjs; тот же модуль использует scripts/acceptance.mjs.
import { createScenario, ROLES_CAST } from './scenario.mjs';
import { esc, rub, hm, tm, short } from '/ui/api.js';

const $ = (s, r = document) => r.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- HTTP с токеном роли ----------
const tokens = {};
async function http(method, path, body, role) {
  const headers = {};
  if (role && tokens[role]) headers.Authorization = `Bearer ${tokens[role]}`;
  let payload;
  if (body !== undefined && body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(path, { method, headers, body: payload, credentials: 'omit' });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json().catch(() => ({})) : await res.arrayBuffer();
  if (!res.ok) throw Object.assign(new Error((data && data.error) || `Ошибка ${res.status}`), { status: res.status, data });
  return data;
}
async function loginAs(role, userId) {
  const r = await http('POST', '/api/auth/demo-login', userId ? { userId } : { role });
  tokens[role] = r.token;
  return r.user;
}

const S = createScenario({ http, loginAs, sandbox: `show-${Math.random().toString(36).slice(2, 10)}` });
let step = -1;
let busy = false;
let auto = false;
let snap = null;
let prevSnap = null;
let timerStart = null;
let timerStop = null;
let timerIv = null;

// ---------- рендер ----------
function panelHtml(role, rows, foot, changed) {
  const c = ROLES_CAST[role];
  return `<article class="pn ${changed ? 'synced' : ''} ${S.steps[step]?.actor === role ? 'turn' : ''}" data-role="${role}">
    <header><span class="av">${esc(c.ini)}</span><div><b>${esc(c.name)}</b><small>${esc(c.role)} · ${esc(c.org)}</small></div><i class="pn-sync">обновлено</i></header>
    <dl>${rows.map(([k, v, cls]) => `<div class="${cls || ''}"><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>
    <footer>${foot}</footer>
  </article>`;
}

function footFor(role) {
  const st = S.steps[step + 1];
  if (st && st.actor === role && !busy) return `<button class="pn-btn" tabindex="-1">${esc(st.press)}</button>`;
  return `<div class="pn-wait">${esc((snap?.waits || {})[role] || 'Ждёт следующего шага')}</div>`;
}

function renderPanels() {
  if (!snap) return;
  const host = $('#stPanels');
  const deny = snap.deny;
  host.innerHTML = ['customer', 'carrier', 'bank', 'observer'].map((role) => {
    const rows = snap.panels[role] || [];
    const changed = prevSnap && JSON.stringify(prevSnap.panels[role]) !== JSON.stringify(rows);
    let html = panelHtml(role, rows, footFor(role), changed);
    if (deny && deny.role === role) html = html.replace('<footer>', `<div class="pn-deny"><b>403 · сервер отказал</b>${esc(deny.text)}</div><footer>`);
    return html;
  }).join('');
}

function renderChain() {
  const host = $('#stChain');
  const blocks = snap?.blocks || [];
  if (!blocks.length) { host.innerHTML = '<span class="muted small">Записей ещё нет — первая появится, когда заявка будет создана.</span>'; return; }
  const known = new Set([...host.querySelectorAll('.blk')].map((b) => b.dataset.h));
  host.innerHTML = blocks.map((b, i) => `${i ? '<span class="link"></span>' : ''}<div class="blk r-${esc(b.role || 'system')} ${known.has(String(b.height)) ? '' : 'new'} ${b.endorsed ? 'endorsed' : ''}" data-h="${esc(b.height)}">
      <span class="bn">#${esc(b.height)} · ${esc(b.time || '')}</span><b>${esc(b.title)}</b><span class="bt">${esc(b.sub || '')}</span><code>${esc(short(b.hash, 12))}</code></div>`).join('');
  host.scrollTo({ left: host.scrollWidth, behavior: 'smooth' });
}

function renderRoute() {
  const p = snap?.progress ?? 0;
  const road = $('.rt-road');
  const w = road.clientWidth - 64;
  $('#rtTruck').style.left = `${Math.max(0, Math.min(1, p)) * w}px`;
  $('#rtDone').style.width = `${Math.max(0, Math.min(1, p)) * 100}%`;
  if (snap?.route) {
    $('#rtFrom').textContent = snap.route.from;
    $('#rtTo').textContent = snap.route.to;
    $('#rtTime').textContent = snap.route.fromNote || '—';
    $('#rtArr').textContent = snap.route.toNote || '—';
  }
}

function renderSteps() {
  $('#stSteps').innerHTML = S.steps.map((s, i) => `<span class="sd ${i < step + 1 ? 'done' : ''} ${i === step + 1 ? 'cur' : ''}"><i>${i + 1}</i><b>${esc(s.dot)}</b></span>`).join('');
  const nx = S.steps[step + 1];
  const btn = $('#stNext');
  btn.classList.toggle('danger', !!nx?.deny);
  btn.innerHTML = nx ? `${esc(nx.btn)} <kbd>→</kbd>` : 'Итоги <kbd>→</kbd>';
  btn.disabled = busy;
}

function renderWhy(text) {
  const el = $('#whyTxt');
  el.classList.remove('in');
  void el.offsetWidth;
  el.textContent = text;
  el.classList.add('in');
}

function renderTimer() {
  const el = $('#timer');
  if (!timerStart) { $('#timerVal').textContent = '0:00'; el.className = 'timer'; return; }
  const ms = (timerStop || Date.now()) - timerStart;
  const s = Math.floor(ms / 1000);
  $('#timerVal').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  el.className = `timer ${timerStop ? (ms <= 300000 ? 'ok' : '') : 'run'}`;
}

function renderAll() { renderPanels(); renderChain(); renderRoute(); renderSteps(); renderTimer(); }

async function refresh() {
  prevSnap = snap;
  snap = await S.snapshot();
  renderAll();
}

// ---------- управление ----------
async function start(withAuto = false) {
  $('#stIntro').classList.add('hidden');
  $('#stRun').classList.remove('hidden');
  step = -1; busy = true; timerStart = null; timerStop = null; snap = null; prevSnap = null;
  renderSteps();
  renderWhy('Готовим песочницу показа: вход за заказчика, водителя, арбитра и банк-наблюдатель…');
  try {
    await S.init();
    await refresh();
    renderWhy(S.intro);
  } catch (e) { renderWhy(`Не удалось подготовить показ: ${e.message}`); }
  busy = false;
  renderSteps(); renderPanels();
  if (withAuto) setAuto(true);
}

async function next() {
  if (busy) return;
  if (step + 1 >= S.steps.length) { showFinal(); return; }
  const st = S.steps[step + 1];
  busy = true; renderSteps();
  const pressBtn = document.querySelector(`.pn[data-role="${st.actor}"] .pn-btn`);
  pressBtn?.classList.add('press');
  await sleep(450);
  try {
    if (st.timerStart && !timerStart) { timerStart = Date.now(); clearInterval(timerIv); timerIv = setInterval(renderTimer, 250); }
    const res = await st.run();
    if (st.timerStop) { timerStop = Date.now(); clearInterval(timerIv); }
    step++;
    await refresh();
    renderWhy(typeof st.why === 'function' ? st.why(res, snap) : st.why);
  } catch (e) {
    renderWhy(`Шаг «${st.dot}» не выполнен: ${e.message}`);
    setAuto(false);
  }
  busy = false;
  renderSteps(); renderPanels();
}

function showFinal() {
  setAuto(false);
  const f = S.final(snap);
  const ov = document.createElement('div');
  ov.className = 'st-final';
  ov.innerHTML = `<div class="sf-card"><p class="st-kicker">Рейс ${esc(f.number || '')} закрыт</p><h2>${esc(f.title)}</h2>${f.note ? `<p class="sf-note">${esc(f.note)}</p>` : ''}
    <ul class="sf-stats">${f.stats.map(([b, s]) => `<li><b>${esc(b)}</b><span>${esc(s)}</span></li>`).join('')}</ul>
    <div class="sf-btns">${f.links.map(([href, label, primary, dl]) => `<a class="${primary ? 'st-go' : 'st-ghost'}" href="${esc(href)}" ${dl ? 'data-dl' : ''} style="display:inline-flex;align-items:center;text-decoration:none">${esc(label)}</a>`).join('')}<button class="st-ghost" id="sfAgain">Показать ещё раз</button></div></div>`;
  $('#stage').append(ov);
  requestAnimationFrame(() => ov.classList.add('in'));
  ov.querySelectorAll('[data-dl]').forEach((a) => a.addEventListener('click', async (e) => {
    e.preventDefault();
    try { await S.download(a.getAttribute('href')); } catch (err) { renderWhy(err.message); }
  }));
  $('#sfAgain').addEventListener('click', () => { ov.remove(); start(); });
}

function setAuto(on) {
  auto = on;
  $('#stAuto').setAttribute('aria-pressed', String(on));
  $('#stAuto').textContent = on ? '❚❚ Пауза' : '▶ Авто';
  if (on) tick();
}
async function tick() {
  while (auto) {
    if (step + 1 >= S.steps.length) { await sleep(3500); if (!auto) return; showFinal(); await sleep(9000); document.querySelector('.st-final')?.remove(); if (!auto) return; await start(); setAuto(true); return; }
    await next();
    await sleep(4200);
  }
}

$('#stStart').addEventListener('click', () => start(false));
$('#stStartAuto').addEventListener('click', () => start(true));
$('#stNext').addEventListener('click', () => next());
$('#stRestart').addEventListener('click', () => { document.querySelector('.st-final')?.remove(); start(); });
$('#stAuto').addEventListener('click', () => setAuto(!auto));
document.addEventListener('keydown', (e) => {
  if ($('#stRun').classList.contains('hidden')) { if (['ArrowRight', 'Enter', ' '].includes(e.key)) { e.preventDefault(); start(); } return; }
  if (['ArrowRight', 'Enter', ' ', 'PageDown'].includes(e.key)) { e.preventDefault(); if (document.querySelector('.st-final')) return; next(); }
});
window.addEventListener('resize', () => snap && renderRoute());
export { rub, hm, tm };
