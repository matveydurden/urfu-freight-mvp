// Админ pricing: справочник ставок (price_corridors) и метрика «заявка за ≤ 5 минут».
import { get, api, post, esc, rub, toast, me } from '/ui/api.js';
import { BODY, len } from '/pricing/common.js';

const root = document.getElementById('root');
const REG = { 66: 'Свердл.', 74: 'Челяб.', 45: 'Курган.', 72: 'Тюмен.', 86: 'ХМАО', 89: 'ЯНАО' };
const r2 = (kop) => (Number(kop) / 100).toString();

async function init() {
  const user = await me();
  if (user?.role !== 'admin') { root.innerHTML = '<div class="notice warn">Справочник ставок правит админ.</div>'; return; }
  root.innerHTML = `<div class="page-head"><div><p class="kicker">Модуль 2 · админ</p><h1>Справочник ставок и метрики</h1>
    <p>Вилка = пробег × ставка ₽/км × коэффициенты металла и тоннажа, не ниже минимального заказа. Региональная ставка (по региону погрузки) приоритетнее общей по УрФО. Изменения пишутся в журнал аудита.</p></div></div>
    <section class="grid-4" id="metric"></section>
    <section class="card" style="margin-top:16px"><div class="card-head"><h2>Ставки</h2></div>
      <div class="table-wrap"><table class="tbl"><thead><tr><th>Регион</th><th>Кузов</th><th>Длина</th><th>Мин ₽/км</th><th>Макс ₽/км</th><th>Мин. заказ ₽</th><th>Простой ₽/ч</th><th></th></tr></thead><tbody id="rows"></tbody></table></div>
      <form class="btn-row" id="add" style="margin-top:12px">
        <select class="inp" name="region_code" style="width:auto"><option value="">УрФО</option>${Object.entries(REG).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
        <select class="inp" name="body_type" style="width:auto">${Object.entries(BODY).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
        <select class="inp" name="length_m" style="width:auto"><option>13.6</option><option>12</option><option>6</option></select>
        <input class="inp inp-sm" name="rate_min_rub_per_km" placeholder="мин" /><input class="inp inp-sm" name="rate_max_rub_per_km" placeholder="макс" /><input class="inp inp-sm" name="min_order_rub" placeholder="мин. заказ" />
        <button class="btn btn-ink btn-sm">Добавить ставку</button></form>
    </section>`;
  root.querySelector('#add').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try { await post('/api/pricing/corridors', Object.fromEntries(new FormData(f))); toast('Ставка добавлена', 'ok'); load(); } catch (err) { toast(err.message, 'bad'); }
  });
  load();
  get('/api/pricing/metrics/time-to-order').then((m) => {
    root.querySelector('#metric').innerHTML = `
      <div class="stat"><small>Заявок с водителем (30 дн.)</small><b>${m.orders}</b></div>
      <div class="stat"><small>Уложились в 5 минут</small><b>${m.share_within_5min ?? '—'}${m.share_within_5min !== null ? '%' : ''}</b><span>${m.within_5min} из ${m.orders}</span></div>
      <div class="stat"><small>Медиана</small><b>${m.median_seconds !== null ? Math.round(m.median_seconds / 6) / 10 + ' мин' : '—'}</b></div>
      <div class="stat"><small>Среднее</small><b>${m.avg_seconds !== null ? Math.round(m.avg_seconds / 6) / 10 + ' мин' : '—'}</b></div>`;
  }).catch(() => {});
}

async function load() {
  const { corridors } = await get('/api/pricing/corridors');
  const rows = root.querySelector('#rows');
  rows.innerHTML = corridors.map((c) => `<tr data-id="${c.id}">
    <td>${c.region_code ? esc(REG[c.region_code] || c.region_code) : 'УрФО'}</td><td>${esc(BODY[c.body_type] || c.body_type)}</td><td>${len(c.length_m)}</td>
    <td><input class="inp inp-sm" name="rate_min_rub_per_km" value="${r2(c.rate_min_kop_per_km)}" /></td>
    <td><input class="inp inp-sm" name="rate_max_rub_per_km" value="${r2(c.rate_max_kop_per_km)}" /></td>
    <td><input class="inp inp-sm" name="min_order_rub" value="${r2(c.min_order_kop)}" /></td>
    <td><input class="inp inp-sm" name="downtime_rate_rub_per_hour" value="${r2(c.downtime_rate_kop_per_hour)}" /></td>
    <td><button class="btn btn-ghost btn-sm" data-save>Сохранить</button></td></tr>`).join('');
  rows.querySelectorAll('[data-save]').forEach((b) => b.addEventListener('click', async () => {
    const tr = b.closest('tr');
    const body = Object.fromEntries([...tr.querySelectorAll('input')].map((i) => [i.name, i.value.replace(',', '.')]));
    try { await api('PUT', `/api/pricing/corridors/${tr.dataset.id}`, body); toast('Сохранено', 'ok'); } catch (e) { toast(e.message, 'bad'); }
  }));
}

init().catch((e) => { root.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; });
