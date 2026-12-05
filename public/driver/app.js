// PWA водителя «РейсКонтроль». Без фреймворка: состояние → render() → innerHTML, делегирование событий.
// Всё, что делает водитель (статус, фото, GPS), сначала ложится в очередь IndexedDB с временем устройства,
// потом доотправляется (online-событие, Background Sync, таймер). Повтор безопасен: сервер дедуплицирует по client_event_id.
import { queueStore, blobStore, kv, uuid } from './store.js';
import { createItem, stats as qStats, syncState, SYNC_LABELS, retryNow, dismissRejected } from './queue-core.js';
import { flushQueue } from './sync.js';
import { createTracker } from './gps.js';
import { compressPhoto } from './photo.js';

// ---------- справочники клиента (зеркало сервера; сервер — источник истины) ----------
const STATUS = { created: 'Создана', reserved: 'Резерв денег', assigned: 'Водитель назначен', loading: 'На погрузке', in_transit: 'В пути', unloaded: 'Выгружен', paid: 'Оплачено', dispute: 'Спор', cancelled: 'Отменена' };
const ACTIONS = {
  accept: { label: 'Принять рейс', from: ['reserved', 'assigned'], to: 'assigned' },
  arrive_loading: { label: 'На погрузке', from: ['assigned'], to: 'loading', needsAccepted: true },
  depart: { label: 'В пути', from: ['loading'], to: 'in_transit', needsAccepted: true },
  unload: { label: 'Выгружен', from: ['in_transit'], to: 'unloaded', needsAccepted: true },
};
const STEPS = ['assigned', 'loading', 'in_transit', 'unloaded', 'paid'];
const STEP_LABEL = { assigned: 'Принят', loading: 'Погрузка', in_transit: 'В пути', unloaded: 'Выгружен', paid: 'Оплачен' };
const PHOTO_KINDS = { loading: 'Укладка груза', seal: 'Пломба', weigh: 'Чек весовой' };
const ZONE_LABEL = { loading: 'Погрузка', unloading: 'Выгрузка', trip: 'Рейс' };
const TRACK_STATUSES = new Set(['assigned', 'loading', 'in_transit', 'unloaded']);
const METALS = { rebar: 'Арматура', sheet: 'Лист г/к, х/к', coil: 'Рулонная сталь', pipe: 'Трубы', beam: 'Балка, швеллер', profile: 'Уголок, профтруба', wire: 'Катанка, проволока' };
const metal = (c) => METALS[c] || c || 'Груз';

const S = {
  me: null, config: null, orders: [], cards: {}, fetchedAt: {}, view: 'list', orderId: null,
  online: navigator.onLine, syncing: false, authRequired: false, queue: [], lastSyncAt: null,
  login: null, tg: null, installEvt: null, toast: null, gps: { error: null, last: null, buffered: 0 }, busy: {},
};
const thumbUrls = new Map();

// ---------- утилиты ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rub = (kop) => (kop == null || Number.isNaN(Number(kop)) ? '—' : `${(Math.round(Number(kop)) / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`);
const hhmm = (t) => (t ? new Date(t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '—');
const dayTime = (t) => (t ? new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
const dur = (min) => { const m = Math.max(0, Math.round(min)); const h = Math.floor(m / 60); return h ? `${h} ч ${String(m % 60).padStart(2, '0')} мин` : `${m} мин`; };
const plural = (n, a, b, c) => { const m10 = n % 10; const m100 = n % 100; return m10 === 1 && m100 !== 11 ? a : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? b : c; };
const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${s} с назад` : s < 3600 ? `${Math.round(s / 60)} мин назад` : `${Math.round(s / 3600)} ч назад`; };

async function api(method, path, body) {
  const res = await fetch(path, { method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Ошибка ${res.status}`), { status: res.status, code: data.code });
  return data;
}

function toast(text, bad = false) {
  S.toast = { text, bad };
  render();
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { S.toast = null; render(); }, 3200);
}

// ---------- очередь ----------
async function loadQueue() { S.queue = await queueStore.all(); }
const pendingFor = (orderId) => S.queue.filter((x) => x.orderId === orderId && ['pending', 'sending', 'failed'].includes(x.state));

async function enqueue(kind, orderId, payload, { blob, sizeBytes = 0, capturedAt = Date.now() } = {}) {
  const item = createItem({ id: uuid(), seq: 0, kind, orderId, payload, capturedAt, sizeBytes });
  await queueStore.add(item, blob);
  await loadQueue();
  render();
  requestSync();
  return item;
}

let swReg = null;
async function requestSync() {
  try { if (swReg?.sync) await swReg.sync.register('rk-driver-sync'); } catch { /* Background Sync недоступен — хватит online/таймера */ }
  if (navigator.onLine) flushNow();
}

let flushing = null;
async function flushNow() {
  if (flushing) return flushing;
  flushing = (async () => {
    S.syncing = true;
    render();
    try {
      const r = await flushQueue({ onProgress: async () => { await loadQueue(); render(); } });
      S.authRequired = r.authRequired;
      if (r.sent > 0) { S.lastSyncAt = Date.now(); refreshData().catch(() => {}); }
    } catch (e) {
      console.warn('flush failed', e);
    } finally {
      S.syncing = false;
      await loadQueue();
      render();
      flushing = null;
    }
  })();
  return flushing;
}

// ---------- данные ----------
async function refreshData() {
  try {
    const cfg = await api('GET', '/api/driver/config');
    S.config = cfg;
    S.me = cfg.user;
    S.authRequired = false;
    await kv.set('config', cfg);
    const { orders } = await api('GET', '/api/driver/orders');
    S.orders = orders;
    await kv.set('orders', orders);
    if (S.orderId) await loadCard(S.orderId);
  } catch (e) {
    if (e.status === 401) { S.authRequired = true; if (!S.me) await showLogin(); }
    else if (e.status === 403) { S.me = null; await showLogin('Приложение водителя — для роли «Перевозчик / водитель». Войдите как водитель.'); }
  }
  render();
}

async function loadCard(id) {
  try {
    const { order } = await api('GET', `/api/driver/orders/${id}`);
    S.cards[id] = order;
    S.fetchedAt[id] = Date.now();
    await kv.set(`order:${id}`, { order, at: Date.now() });
  } catch (e) {
    if (!S.cards[id]) {
      const c = await kv.get(`order:${id}`);
      if (c) { S.cards[id] = c.order; S.fetchedAt[id] = c.at; }
    }
  }
}

/** Оптимистичный статус: серверный + действия из очереди (ещё не доставленные). */
function effective(order) {
  if (!order) return null;
  let status = order.status;
  let acceptedAt = order.acceptedAt;
  const queued = [];
  for (const it of pendingFor(order.id).filter((x) => x.kind === 'status').sort((a, b) => a.seq - b.seq)) {
    const a = ACTIONS[it.payload.action];
    if (!a) continue;
    if (it.payload.action === 'accept') acceptedAt = acceptedAt || it.capturedAt;
    status = a.to;
    queued.push(it);
  }
  const actions = Object.entries(ACTIONS).filter(([k, a]) => {
    if (k === 'accept') return (status === 'reserved') || (status === 'assigned' && !acceptedAt);
    return a.from.includes(status) && (!a.needsAccepted || acceptedAt);
  }).map(([k]) => k);
  return { status, acceptedAt, actions, queued };
}

// ---------- действия водителя ----------
async function doAction(orderId, action) {
  if (S.busy[orderId]) return;
  S.busy[orderId] = true;
  render();
  try {
    const pos = await tracker.current(2500);
    await enqueue('status', orderId, { action, ...(pos ? { lat: pos.lat, lon: pos.lon, accuracy: pos.accuracy } : {}) });
    const label = ACTIONS[action].label;
    toast(navigator.onLine ? `«${label}» — отправляем` : `«${label}» сохранён на телефоне, уйдёт при появлении сети`);
    const eff = effective(S.cards[orderId] || S.orders.find((o) => o.id === orderId));
    if (eff && TRACK_STATUSES.has(eff.status) && eff.acceptedAt) startTracking(orderId);
  } finally {
    S.busy[orderId] = false;
    render();
  }
}

async function takePhoto(orderId, kind, file) {
  if (!file) return;
  const capturedAt = Date.now(); // момент съёмки в приложении
  const order = S.cards[orderId] || S.orders.find((o) => o.id === orderId);
  try {
    const pos = await tracker.current(2500);
    const c = await compressPhoto(file, { capturedAt, orderNumber: order?.number, kindLabel: PHOTO_KINDS[kind], coords: pos });
    await enqueue('photo', orderId, { kind, width: c.width, height: c.height, original_size: c.originalSize, file_last_modified: file.lastModified || null, ...(pos ? { lat: pos.lat, lon: pos.lon, accuracy: pos.accuracy } : {}) }, {
      blob: { blob: c.blob, thumb: c.thumb }, sizeBytes: Math.ceil(c.size * 1.37), capturedAt,
    });
    toast(`${PHOTO_KINDS[kind]}: ${Math.round(c.originalSize / 1024)} КБ → ${Math.round(c.size / 1024)} КБ, ${navigator.onLine ? 'отправляем' : 'в очереди'}`);
  } catch (e) {
    toast(`Не удалось обработать фото: ${e.message}`, true);
  }
}

// ---------- GPS ----------
const tracker = createTracker({
  uuid,
  onFlush: async (orderId, points) => {
    await enqueue('gps', orderId, { points: points.map((p) => ({ id: p.id, lat: p.lat, lon: p.lon, accuracy: p.accuracy, speed: p.speed, heading: p.heading, ts: p.ts })) }, { sizeBytes: points.length * 140, capturedAt: points[0].ts });
  },
  onPoint: (p, n) => { S.gps.last = p; S.gps.buffered = n; S.gps.error = null; render(); },
  onError: (msg) => { S.gps.error = msg; render(); },
});
async function startTracking(orderId) {
  if (tracker.start(orderId)) await kv.set('tracking', orderId);
  render();
}
async function stopTracking() {
  await tracker.stop();
  await kv.del('tracking');
  S.gps.buffered = 0;
  render();
}

// ---------- вход ----------
async function showLogin(note) {
  S.login = { note: note || null, users: [], phone: '', otpSent: false, devCode: null };
  try {
    const { users } = await api('GET', '/api/auth/demo-users');
    S.login.users = users.filter((u) => u.role === 'carrier');
  } catch { /* демо-режим выключен */ }
  render();
}

// ---------- Telegram ----------
async function tgInvite() {
  try {
    S.tg = { ...(await api('POST', '/api/driver/telegram/invite')), linked: false };
  } catch (e) { toast(e.message, true); }
  render();
}
async function tgMockStart() {
  try {
    const r = await api('POST', '/api/driver/telegram/mock-start', { code: S.tg.code });
    if (r.linked) { S.tg.linked = true; if (S.me) S.me.telegramLinked = true; toast('Telegram подключён (мок): уведомления о рейсах будут приходить в чат'); }
    else toast(r.reply || 'Не удалось', true);
  } catch (e) { toast(e.message, true); }
  render();
}

// ---------- отрисовка ----------
const ICON = {
  truck: '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h11v9H3zM14 9h4l3 3v3h-7z"/><circle cx="7" cy="17" r="2" fill="#ff5a1f"/><circle cx="17" cy="17" r="2" fill="#ff5a1f"/></svg>',
  back: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M15 5l-7 7 7 7"/></svg>',
  cam: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>',
  pin: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>',
  clock: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" style="vertical-align:-2px"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  arrow: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  wifi: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M2 8.8a15 15 0 0 1 20 0M5 12.6a10 10 0 0 1 14 0M8.5 16.4a5 5 0 0 1 7 0"/><path d="M3 3l18 18"/></svg>',
};

function syncChip() {
  const st = qStats(S.queue);
  const state = syncState(st, { online: S.online, syncing: S.syncing, authRequired: S.authRequired });
  const label = state === 'synced' ? 'Отправлено' : state === 'offline' ? (st.queued ? 'Нет сети' : 'Офлайн') : state === 'syncing' ? 'Отправка' : state === 'queued' ? 'В очереди' : state === 'error' ? 'Отклонено' : 'Войти';
  const n = state === 'error' ? st.rejected : st.queued;
  return `<button class="sync" data-go="queue" data-state="${state}" title="${esc(SYNC_LABELS[state])}" aria-label="Очередь: ${esc(SYNC_LABELS[state])}, ${n}"><span class="dot"></span>${label}${n ? ` <span class="n" data-testid="queue-count">${n}</span>` : ''}</button>`;
}

function header() {
  const back = S.view !== 'list' && !S.login ? `<button class="back" data-go="list" aria-label="Назад">${ICON.back}</button>` : '';
  const title = S.view === 'order' ? (S.cards[S.orderId]?.number || S.orders.find((o) => o.id === S.orderId)?.number || 'Рейс') : S.view === 'queue' ? 'Очередь отправки' : S.view === 'profile' ? 'Профиль' : 'РейсКонтроль';
  const sub = S.view === 'list' ? 'водитель' : S.me?.fullName?.split(' ')[0] || '';
  const initials = (S.me?.fullName || '?').split(' ').slice(0, 2).map((w) => w[0]).join('');
  return `<header class="top">${back}<div class="brand">${back ? '' : `<span class="brand-mark">${ICON.truck}</span>`}<div style="min-width:0"><b>${esc(title)}</b><small>${esc(sub)}</small></div></div>
    ${S.me ? syncChip() : ''}${S.me && S.view !== 'profile' ? `<button class="me-btn" data-go="profile" aria-label="Профиль">${esc(initials)}</button>` : ''}</header>
    ${!S.online ? `<div class="netbar" role="status">${ICON.wifi}<span><b>Нет сети.</b> Статусы, фото и GPS сохраняются на телефоне и уйдут сами, когда появится связь.</span></div>` : ''}
    ${S.authRequired && S.me ? `<div class="netbar warn" role="alert"><span>Сессия истекла — <button class="btn btn-sm" data-act="relogin">войти заново</button>. Очередь не потеряется.</span></div>` : ''}`;
}

function statusChip(status, pending) {
  return `<span class="chip s-${status} ${pending ? 'pending' : ''}">${pending ? `${ICON.clock} ` : ''}${esc(STATUS[status] || status)}</span>`;
}

function viewList() {
  const install = S.installEvt ? `<div class="install"><p><b>Установите приложение на экран</b><br>Работает как обычное: без браузера и без сети.</p><button class="btn btn-sm btn-dark" data-act="install">Установить</button></div>` : '';
  const items = S.orders.map((o) => {
    const eff = effective(o);
    const q = pendingFor(o.id).length;
    return `<button class="trip" data-open="${o.id}">
      <div class="row1"><span class="num">${esc(o.number)}</span>${statusChip(eff.status, eff.queued.length)}</div>
      <div class="route">${esc(o.from.city)}<span class="arr">→</span>${esc(o.to.city)}</div>
      <div class="meta">${esc(metal(o.cargo.metal))}${o.cargo.weightT ? ` · ${esc(o.cargo.weightT)} т` : ''}${o.distanceKm ? ` · ${Math.round(o.distanceKm)} км` : ''}</div>
      <div class="meta">Погрузка ${dayTime(o.loadingAt)} · <span class="money">${rub(o.totalKop ?? o.freightKop)}</span></div>
      ${q ? `<span class="badge-q">в очереди: ${q}</span>` : ''}
    </button>`;
  }).join('');
  return `<main>${install}<h1>Мои рейсы</h1>${items || `<div class="empty card">Пока нет рейсов.<br>Когда заказчик выберет вас и зарезервирует оплату, рейс появится здесь${S.me?.telegramLinked ? ' и придёт в Telegram' : ''}.</div>`}
    ${S.me && !S.me.telegramLinked ? `<div class="card"><h2>Уведомления в Telegram</h2><p class="muted" style="margin:0 0 10px;font-size:13.5px">Назначение рейса, смена статуса, простой и споры — сразу в чат.</p><button class="btn btn-sm" data-go="profile">Подключить</button></div>` : ''}</main>`;
}

function zoneBlock(z, norm, fetchedAt) {
  // открытый визит «тикает» локально между обновлениями с сервера
  const extra = z.inside && fetchedAt ? (Date.now() - fetchedAt) / 60000 : 0;
  const minutes = z.minutes + extra;
  const max = Math.max(norm * 1.5, minutes);
  const over = Math.max(0, minutes - norm);
  const w = Math.min(100, (minutes / max) * 100);
  const state = z.inside ? `<span class="live">● в зоне с ${hhmm(z.enteredAt)}</span>` : z.exitedAt ? `выехал ${hhmm(z.exitedAt)}` : z.enteredAt ? '' : 'ещё не были';
  return `<div class="zone" data-zone="${z.zone}"><div class="zh"><b>${ZONE_LABEL[z.zone]}</b><span class="zt">${dur(minutes)} / ${dur(norm)}</span></div>
    <div class="bar"><i class="${over > 0 ? 'over' : ''}" style="width:${w}%"></i><span class="norm" style="left:${(norm / max) * 100}%"></span></div>
    <div class="zs">${state}${over > 0 ? ` · сверх норматива ${dur(over)}${z.line?.amountKop ? ` · ${z.inside ? 'прогноз ' : ''}+${rub(z.line.amountKop)}` : ''}` : ''}</div></div>`;
}

function viewOrder() {
  const o = S.cards[S.orderId] || S.orders.find((x) => x.id === S.orderId);
  if (!o) return '<main><p class="muted">Рейс не найден в кэше. Подключитесь к сети.</p></main>';
  const eff = effective(o);
  const idx = STEPS.indexOf(eff.status);
  const steps = STEPS.map((s, i) => {
    const done = idx > i || (s === 'assigned' && eff.acceptedAt && idx >= 0);
    const pend = eff.queued.some((q) => ACTIONS[q.payload.action].to === s);
    return `<div class="step ${pend ? 'pend' : done ? 'done' : idx === i ? 'cur' : ''}"><i></i>${STEP_LABEL[s]}</div>`;
  }).join('');
  const dt = o.downtime;
  const norm = dt?.normMinutes ?? S.config?.normMinutes ?? 240;
  const zones = dt ? dt.zones.map((z) => zoneBlock(z, norm, S.fetchedAt[o.id])).join('') : '<p class="muted">Нет данных (офлайн)</p>';
  const photosSrv = (o.photos || []);
  const photosLocal = S.queue.filter((x) => x.orderId === o.id && x.kind === 'photo' && x.state !== 'done');
  const kinds = Object.entries(PHOTO_KINDS).map(([k, label]) => {
    const n = photosSrv.filter((p) => p.kind === k).length + photosLocal.filter((p) => p.payload.kind === k).length;
    return `<button type="button" class="ph-kind ${n ? 'has' : ''}" data-shoot="${k}" data-testid="photo-${k}" aria-label="Сфотографировать: ${label}">${ICON.cam}<span>${label}</span><span class="cnt">${n ? `${n} шт.` : 'снять'}</span></button>`;
  }).join('');
  const thumbs = [
    ...photosLocal.map((p) => `<div class="thumb" data-local="${p.id}"><img alt="" data-thumb="${p.id}" src="${thumbUrls.get(p.id) || ''}"><span class="tag q">${p.state === 'rejected' ? 'отклонено' : 'в очереди'}</span><span class="tm">${PHOTO_KINDS[p.payload.kind]} · ${hhmm(p.capturedAt)}</span></div>`),
    ...photosSrv.slice().reverse().map((p) => `<div class="thumb"><img alt="${esc(PHOTO_KINDS[p.kind] || 'Фото')}" loading="lazy" src="${p.url}"><span class="tag">✓</span><span class="tm">${PHOTO_KINDS[p.kind] || ''} · ${hhmm(p.capturedAt)}</span></div>`),
  ].join('');
  const tracking = tracker.active && tracker.orderId === o.id;
  const gpsLine = S.gps.error ? `<span style="color:var(--bad)">${esc(S.gps.error)}</span>` : tracking ? (S.gps.last ? `точка ${ago(S.gps.last.ts)} · ±${S.gps.last.accuracy} м · в буфере ${tracker.buffered}` : 'ждём первую точку…') : 'выключен — геозоны и простой не считаются';
  const timeline = (o.timeline || []).slice(-8).reverse().map((e) => {
    const late = e.receivedAt && new Date(e.receivedAt) - new Date(e.at) > 60000;
    const txt = e.type === 'status' ? `${ACTIONS[e.payload?.action]?.label || 'Статус'}` : e.type === 'photo' ? `Фото: ${PHOTO_KINDS[e.payload?.kind] || ''}` : e.type === 'geofence_enter' ? `Въезд в зону: ${ZONE_LABEL[e.payload?.zone] || ''} — таймер простоя запущен` : `Выезд из зоны: ${ZONE_LABEL[e.payload?.zone] || ''} — таймер остановлен`;
    return `<li><time>${hhmm(e.at)}</time><span>${esc(txt)}${late ? `<br><span class="late">доставлено позже: ${hhmm(e.receivedAt)}</span>` : ''}</span></li>`;
  }).join('');
  const next = eff.actions[0];
  const mapUrl = o.from.lat && o.to.lat ? `https://yandex.ru/maps/?rtext=${o.from.lat},${o.from.lon}~${o.to.lat},${o.to.lon}&rtt=auto` : null;
  const accrued = dt?.accrued?.downtimeKop ?? o.downtimeKop ?? 0;
  const forecast = dt?.forecast?.downtimeKop ?? 0;
  return `<main>
    <div class="card"><div class="row1" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">${statusChip(eff.status, eff.queued.length)}<span class="num">${esc(o.number)}</span></div>
      <div class="steps">${steps}</div>
      <div class="stops"><div class="stop"><b>${esc(o.from.city)}</b><span>${esc(o.from.address || '')}</span><br><span class="mono">погрузка ${dayTime(o.loadingAt)}</span></div>
      <div class="stop to"><b>${esc(o.to.city)}</b><span>${esc(o.to.address || '')}</span></div></div>
      <div class="meta" style="margin-top:10px">${esc(metal(o.cargo.metal))}${o.cargo.weightT ? ` · ${esc(o.cargo.weightT)} т` : ''}${o.cargo.koniki ? ' · нужны коники' : ''}${o.distanceKm ? ` · ${Math.round(o.distanceKm)} км` : ''} · геозона ${o.geofenceRadiusM} м</div>
      ${mapUrl ? `<div class="links"><a class="link" href="${mapUrl}" target="_blank" rel="noopener">Маршрут в Яндекс.Картах</a></div>` : ''}
    </div>

    <div class="sec">Фото с таймстемпом</div>
    <div class="card"><div class="ph-kinds">${kinds}</div>${thumbs ? `<div class="thumbs">${thumbs}</div>` : ''}
      <p class="muted" style="font-size:12px;margin:10px 0 0">Сжимается на телефоне до 1600 px, на снимок ставится время и координаты. Без сети — в очередь.</p></div>

    <div class="sec">Простой</div>
    <div class="card" data-testid="downtime">${zones}
      <div class="totals"><span>Фрахт</span><span class="money">${rub(o.freightKop)}</span>
      <span>Простой начислен</span><span class="money">${rub(accrued)}</span>
      ${forecast > accrued ? `<span class="muted">Прогноз (машина в зоне)</span><span class="money muted">${rub(forecast)}</span>` : ''}
      <span class="sum">Итого к оплате</span><span class="money sum">${rub((o.freightKop || 0) + accrued)}</span></div>
      <p class="muted" style="font-size:12px;margin:8px 0 0">Норматив ${dur(norm)} на точку, сверх — по ставке ${rub(dt?.ratePerHourKop)}/ч, шаг ${dt?.roundStepMinutes ?? 15} мин. Таймер запускается и останавливается по GPS-геозоне.</p></div>

    <div class="sec">GPS</div>
    <div class="card"><div class="gps ${tracking ? 'on' : ''}"><span class="gi">${ICON.pin}</span><div class="gt"><b>Трекинг ${tracking ? 'включён' : 'выключен'}</b><span class="muted">${gpsLine}</span></div>
      <button class="switch" role="switch" aria-checked="${tracking}" aria-label="GPS-трекинг" data-act="gps" data-id="${o.id}"></button></div></div>

    ${timeline ? `<div class="sec">События</div><div class="card"><ul class="tl">${timeline}</ul></div>` : ''}
    ${S.config?.demoMode ? `<div class="card"><h2>Демо</h2><p class="muted" style="font-size:13px;margin:0 0 10px">Симулятор отправит трек поездки: 5 ч на погрузке, обрыв связи в пути (точки придут пачкой), 2,5 ч на выгрузке.</p><button class="btn btn-sm" data-act="simulate" data-id="${o.id}">Прогнать симуляцию поездки</button></div>` : ''}
  </main>
  <div class="dock"><div class="inner">
    ${eff.queued.length ? `<div class="hint">${ICON.clock} ${eff.queued.map((q) => `«${ACTIONS[q.payload.action].label}» ${hhmm(q.capturedAt)}`).join(', ')} — ${S.online ? 'отправляется' : 'ждёт сети'}</div>` : ''}
    ${next ? `<button class="btn btn-primary btn-block" data-action="${next}" data-id="${o.id}" ${S.busy[o.id] ? 'disabled' : ''}>${ACTIONS[next].label}</button>` : `<div class="hint">${eff.status === 'unloaded' ? 'Рейс выгружен. Оплата — после подтверждения заказчиком (автоакцепт 24–48 ч).' : eff.status === 'paid' ? 'Рейс оплачен.' : eff.status === 'dispute' ? 'По рейсу открыт спор — ждите решения арбитра.' : 'Действий нет.'}</div>`}
  </div></div>`;
}

function viewQueue() {
  const st = qStats(S.queue);
  const label = { status: 'Статус', photo: 'Фото', gps: 'GPS' };
  const ic = { status: ICON.arrow, photo: ICON.cam.replace('<svg ', '<svg width="17" height="17" '), gps: ICON.pin.replace('width="20" height="20"', 'width="17" height="17"') };
  const stName = { pending: 'ждёт', sending: 'отправка', failed: 'повтор', done: 'отправлено', rejected: 'отклонено' };
  const rows = S.queue.slice().sort((a, b) => b.seq - a.seq).slice(0, 60).map((x) => {
    const o = S.orders.find((y) => y.id === x.orderId);
    const what = x.kind === 'status' ? ACTIONS[x.payload.action]?.label : x.kind === 'photo' ? PHOTO_KINDS[x.payload.kind] : `${x.payload.points?.length || 0} ${plural(x.payload.points?.length || 0, 'точка', 'точки', 'точек')}`;
    const retry = x.state === 'failed' && x.nextAttemptAt > Date.now() ? ` · через ${Math.ceil((x.nextAttemptAt - Date.now()) / 1000)} с` : '';
    return `<div class="q-item"><span class="q-ic">${ic[x.kind] || '•'}</span><div><b>${label[x.kind] || x.kind}: ${esc(what || '')}</b><small>${esc(o?.number || '')} · снято ${dayTime(x.capturedAt)}${x.attempts ? ` · попыток ${x.attempts}` : ''}${retry}</small>${x.lastError && x.state !== 'done' ? `<small style="color:var(--bad)">${esc(x.lastError)}</small>` : ''}</div>
      <div style="display:grid;gap:4px;justify-items:end"><span class="q-state ${x.state}">${stName[x.state]}</span>${x.state === 'rejected' ? `<button class="btn btn-sm btn-ghost" data-dismiss="${x.id}">убрать</button>` : ''}</div></div>`;
  }).join('');
  return `<main><div class="stats"><div class="stat"><b data-testid="q-queued">${st.queued}</b><span>в очереди</span></div><div class="stat"><b>${st.done}</b><span>отправлено</span></div><div class="stat"><b>${st.rejected}</b><span>отклонено</span></div></div>
    <div class="card"><p style="margin:0 0 10px;font-size:14px"><b>${esc(SYNC_LABELS[syncState(st, { online: S.online, syncing: S.syncing, authRequired: S.authRequired })])}</b>${S.lastSyncAt ? `<br><span class="muted" style="font-size:13px">последняя отправка ${hhmm(S.lastSyncAt)}</span>` : ''}</p>
      <button class="btn btn-dark btn-block" data-act="flush" ${!S.online || !st.queued ? 'disabled' : ''}>Отправить сейчас</button>
      <p class="muted" style="font-size:12px;margin:10px 0 0">Отправка идёт сама: при появлении сети, в фоне (Background Sync) и каждые 30 с. Повторная отправка безопасна — сервер не создаст дубль. Время событий — момент нажатия или съёмки.</p></div>
    <div class="card">${rows || '<p class="muted" style="margin:0">Очередь пуста.</p>'}</div></main>`;
}

function viewProfile() {
  const tg = S.tg;
  const linked = S.me?.telegramLinked || tg?.linked;
  return `<main><div class="hero"><h1>${esc(S.me?.fullName || '')}</h1><p>${esc(S.me?.org || '')} · перевозчик</p></div>
    <div class="card"><h2>Telegram-уведомления</h2>
      ${linked ? `<p class="ok-line">✓ Подключено</p><p class="muted" style="font-size:13px">Назначение рейса, статусы, простой и споры приходят в чат. Отключить — /stop в боте.</p>` : tg ? `
        <p style="font-size:14px;margin:0">Откройте бота <b>@${esc(tg.botName)}</b> и отправьте код (или нажмите ссылку):</p>
        <div class="code" data-testid="tg-code">${esc(tg.code)}</div>
        <a class="btn btn-dark btn-block" href="${esc(tg.deepLink)}" target="_blank" rel="noopener">Открыть Telegram</a>
        <p class="muted" style="font-size:12px">Код действует 24 ч, одноразовый.</p>
        ${tg.mode === 'mock' ? `<button class="btn btn-block btn-sm" data-act="tg-mock">Имитировать «/start ${esc(tg.code)}» (мок-режим)</button>` : ''}`
        : `<p class="muted" style="font-size:13.5px">Получайте назначение рейса, смену статуса, простой и споры в Telegram. Номера телефонов и ФИО в бот не передаются.</p><button class="btn btn-primary btn-block" data-act="tg-invite">Подключить Telegram</button>`}
    </div>
    <div class="card"><h2>Приложение</h2><p class="muted" style="font-size:13px;margin:0 0 10px">${navigator.serviceWorker?.controller ? 'Офлайн-режим включён: оболочка и данные рейсов сохранены на телефоне.' : 'Офлайн-режим включится после перезагрузки страницы.'}${S.installEvt ? '' : ' Установка на экран: меню браузера → «Добавить на главный экран».'}</p>
      ${S.installEvt ? '<button class="btn btn-sm btn-dark" data-act="install">Установить на экран</button>' : ''}</div>
    <button class="btn btn-block btn-ghost" data-act="logout">Выйти</button></main>`;
}

function viewLogin() {
  const L = S.login;
  const demo = L.users.length ? `<div class="sec">Демо-вход</div>${L.users.map((u) => `<button class="who" data-login="${u.id}"><span class="av">${esc(u.fullName.split(' ').map((w) => w[0]).slice(0, 2).join(''))}</span><span><b>${esc(u.fullName)}</b><br><span class="muted" style="font-size:13px">${esc(u.org || '')}</span></span></button>`).join('')}` : '';
  return `<header class="top"><div class="brand"><span class="brand-mark">${ICON.truck}</span><div><b>РейсКонтроль</b><small>водитель</small></div></div></header>
  <main><div class="hero"><h1>Вход для водителя</h1><p>Рейсы, статусы, фото погрузки и весов. Работает без интернета — всё доотправится само. Для перевозчиков бесплатно.</p></div>
    ${L.note ? `<div class="card" style="border-color:#ffd0bb;background:var(--signal-soft)">${esc(L.note)}</div>` : ''}
    <div class="card"><form data-form="otp">
      <label class="field">Телефон<input name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="+7 900 000-00-00" value="${esc(L.phone)}" required></label>
      ${L.otpSent ? `<label class="field">Код из SMS${L.devCode ? ` <span class="muted">(демо: ${esc(L.devCode)})</span>` : ''}<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></label>` : ''}
      <button class="btn btn-dark btn-block" type="submit">${L.otpSent ? 'Войти' : 'Получить код'}</button></form></div>
    ${demo}</main>`;
}

function render() {
  const root = document.getElementById('app');
  if (S.login && !S.me) {
    root.innerHTML = viewLogin() + (S.toast ? `<div class="toast ${S.toast.bad ? 'bad' : ''}" role="status">${esc(S.toast.text)}</div>` : '');
    return;
  }
  const body = S.view === 'order' ? viewOrder() : S.view === 'queue' ? viewQueue() : S.view === 'profile' ? viewProfile() : viewList();
  root.innerHTML = header() + body + (S.toast ? `<div class="toast ${S.toast.bad ? 'bad' : ''}" role="status">${esc(S.toast.text)}</div>` : '');
  // миниатюры фото из очереди (Blob из IndexedDB)
  root.querySelectorAll('img[data-thumb]').forEach(async (img) => {
    const id = img.dataset.thumb;
    if (thumbUrls.has(id)) return;
    const rec = await blobStore.get(id);
    if (rec?.thumb) { const u = URL.createObjectURL(rec.thumb); thumbUrls.set(id, u); img.src = u; }
  });
}

// ---------- навигация и события ----------
function go(view, orderId, { push = true } = {}) {
  S.view = view;
  if (orderId) S.orderId = orderId;
  const hash = view === 'order' ? `#order/${S.orderId}` : view === 'list' ? '#' : `#${view}`;
  // pushState — чтобы системная кнопка «Назад» на Android возвращала к списку, а не закрывала приложение
  if (push && location.hash !== hash && !(hash === '#' && !location.hash)) history.pushState(null, '', hash === '#' ? location.pathname : hash);
  if (view === 'order' && S.orderId) loadCard(S.orderId).then(render);
  window.scrollTo(0, 0);
  render();
}
function routeFromHash() {
  const m = location.hash.match(/^#order\/(.+)$/);
  if (m) return go('order', m[1], { push: false });
  if (['#queue', '#profile'].includes(location.hash)) return go(location.hash.slice(1), null, { push: false });
  return go('list', null, { push: false });
}
window.addEventListener('popstate', routeFromHash);
window.addEventListener('hashchange', routeFromHash);

document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-go],[data-open],[data-action],[data-act],[data-login],[data-dismiss]');
  if (!t) return;
  if (t.dataset.go) return go(t.dataset.go);
  if (t.dataset.open) return go('order', t.dataset.open);
  if (t.dataset.action) return doAction(t.dataset.id, t.dataset.action);
  if (t.dataset.dismiss) {
    const items = dismissRejected(S.queue, t.dataset.dismiss);
    await queueStore.remove([t.dataset.dismiss]);
    S.queue = items;
    return render();
  }
  if (t.dataset.login) {
    try {
      await api('POST', '/api/auth/demo-login', { userId: t.dataset.login });
      S.login = null;
      S.authRequired = false;
      await refreshData();
      flushNow();
    } catch (err) { toast(err.message, true); }
    return;
  }
  switch (t.dataset.act) {
    case 'gps': return tracker.active && tracker.orderId === t.dataset.id ? stopTracking() : startTracking(t.dataset.id);
    case 'flush': await queueStore.putMany(retryNow(S.queue)); await loadQueue(); return flushNow();
    case 'tg-invite': return tgInvite();
    case 'tg-mock': return tgMockStart();
    case 'install': if (S.installEvt) { S.installEvt.prompt(); S.installEvt = null; render(); } return;
    case 'relogin': S.me = null; return showLogin('Войдите снова — неотправленные события сохранены и уйдут после входа.');
    case 'logout': await api('POST', '/api/auth/logout').catch(() => {}); await stopTracking(); S.me = null; await kv.del('config'); return showLogin();
    case 'simulate':
      try {
        t.disabled = true;
        const r = await api('POST', '/api/driver/demo/simulate', { orderId: t.dataset.id });
        toast(`Симуляция: ${r.points} точек, ${r.offlinePoints} пришли пачкой после обрыва связи`);
        await loadCard(t.dataset.id);
        render();
      } catch (err) { toast(err.message, true); }
      return;
    default:
  }
});

// Камера: один постоянный <input type=file> вне перерисовываемого #app — перерисовка (прогресс отправки, таймеры)
// не может «потерять» выбранный снимок, пока водитель в приложении камеры.
const camInput = document.getElementById('cam');
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-shoot]');
  if (!t) return;
  S.shootKind = t.dataset.shoot;
  S.shootOrder = S.orderId;
  camInput.value = '';
  camInput.click();
});
camInput.addEventListener('change', () => {
  const file = camInput.files?.[0];
  if (file && S.shootKind) takePhoto(S.shootOrder || S.orderId, S.shootKind, file);
});

document.addEventListener('submit', async (e) => {
  const f = e.target.closest('form[data-form="otp"]');
  if (!f) return;
  e.preventDefault();
  const fd = new FormData(f);
  S.login.phone = String(fd.get('phone') || '');
  try {
    if (!S.login.otpSent) {
      const r = await api('POST', '/api/auth/otp/request', { phone: S.login.phone });
      S.login.otpSent = true;
      S.login.devCode = r.devCode || null;
      render();
    } else {
      const r = await api('POST', '/api/auth/otp/verify', { phone: S.login.phone, code: String(fd.get('code') || '') });
      if (!r.registered) { toast('Телефон не зарегистрирован — пройдите регистрацию перевозчика', true); return; }
      S.login = null;
      await refreshData();
      flushNow();
    }
  } catch (err) { toast(err.message, true); }
});

window.addEventListener('online', async () => {
  S.online = true;
  await queueStore.putMany(retryNow(S.queue));
  await loadQueue();
  render();
  flushNow();
  refreshData();
});
window.addEventListener('offline', () => { S.online = false; render(); });
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); S.installEvt = e; render(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') tracker.flush();
  else if (navigator.onLine) flushNow();
});
window.addEventListener('pagehide', () => tracker.flush());

// ---------- старт ----------
async function boot() {
  if ('serviceWorker' in navigator) {
    try {
      swReg = await navigator.serviceWorker.register('/driver/sw.js', { type: 'module', scope: '/driver/' });
      navigator.serviceWorker.addEventListener('message', async (ev) => {
        if (ev.data?.type === 'synced' || ev.data?.type === 'sync-progress') { await loadQueue(); render(); }
      });
    } catch (e) { console.warn('SW не зарегистрирован', e); }
  }
  S.config = await kv.get('config').catch(() => null);
  S.me = S.config?.user || null;
  S.orders = (await kv.get('orders').catch(() => null)) || [];
  await loadQueue();
  const m = location.hash.match(/^#order\/(.+)$/);
  if (m) { S.view = 'order'; S.orderId = m[1]; const c = await kv.get(`order:${m[1]}`); if (c) { S.cards[m[1]] = c.order; S.fetchedAt[m[1]] = c.at; } }
  else if (['#queue', '#profile'].includes(location.hash)) S.view = location.hash.slice(1);
  render();
  if (navigator.onLine) await refreshData();
  else if (!S.me) await showLogin('Нет сети. Для первого входа нужен интернет.');
  const trackId = await kv.get('tracking').catch(() => null);
  if (trackId && S.me) startTracking(trackId);
  if (navigator.onLine) flushNow();
  setInterval(() => { if (navigator.onLine && qStats(S.queue).queued) flushNow(); }, 30_000);
  setInterval(() => { if (S.view === 'order' || S.view === 'queue') render(); }, 30_000);
}
// отладочный доступ (e2e-проверка в браузере, консоль разработчика)
window.__rk = { S, tracker, flushNow, loadQueue: async () => { await loadQueue(); render(); } };
boot();
