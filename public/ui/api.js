// Общие помощники фронтенда: запросы к API (сессия в cookie), форматирование, тосты.
export async function api(method, path, body) {
  const opt = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined && body !== null) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  const res = await fetch(path, opt);
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json().catch(() => ({})) : await res.blob();
  if (!res.ok) throw Object.assign(new Error((data && data.error) || `Ошибка ${res.status}`), { status: res.status, data });
  return data;
}
export const get = (p) => api('GET', p);
export const post = (p, b = {}) => api('POST', p, b);

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const rub = (kop, frac = false) => (kop === null || kop === undefined ? '—' : `${(Number(kop) / 100).toLocaleString('ru-RU', { minimumFractionDigits: frac ? 2 : 0, maximumFractionDigits: frac ? 2 : 0 })} ₽`);
const TZ = 'Asia/Yekaterinburg';
export const dt = (iso) => (iso ? new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: TZ }) : '—');
export const tm = (iso) => (iso ? new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: TZ }) : '—');
export const hm = (min) => { const m = Math.max(0, Math.round(Number(min) || 0)); return `${Math.floor(m / 60)} ч ${String(m % 60).padStart(2, '0')} мин`; };
export const short = (h, n = 10) => (h ? `${String(h).slice(0, n)}…` : '—');

export const BODY = { shalanda: 'Шаланда', tent_top: 'Тент (верх)', tent: 'Тент', bort: 'Борт' };
export const STATUS_FLOW = ['created', 'reserved', 'assigned', 'loading', 'in_transit', 'unloaded', 'paid'];
export const STATUS_LABEL = { created: 'Создана', reserved: 'Резерв денег', assigned: 'Водитель назначен', loading: 'На погрузке', in_transit: 'В пути', unloaded: 'Выгружен', paid: 'Оплачено', dispute: 'Спор', cancelled: 'Отменена' };
export const STATUS_CHIP = { created: '', reserved: 'info', assigned: 'info', loading: 'signal', in_transit: 'signal', unloaded: 'warn', paid: 'ok', dispute: 'bad', cancelled: '' };

export function toast(text, kind = '') {
  let area = document.getElementById('toastArea');
  if (!area) { area = document.createElement('div'); area.id = 'toastArea'; area.className = 'toast-area'; area.setAttribute('aria-live', 'polite'); document.body.append(area); }
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = text;
  area.append(t);
  setTimeout(() => t.remove(), 4200);
}

let mePromise;
export function me(force = false) {
  if (!mePromise || force) mePromise = get('/api/auth/me').then((r) => r.user).catch(() => null);
  return mePromise;
}
