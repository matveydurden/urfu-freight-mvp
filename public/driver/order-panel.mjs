// Панель модуля driver в карточке рейса кабинета ядра: исполнение рейса глазами заказчика/админа.
// mount(el, { order, user, api, refresh }) — контракт кабинета (docs/CORE_API.md).
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rub = (kop) => `${(Math.round(Number(kop) || 0) / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`;
const t = (v) => (v ? new Date(v).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
const dur = (m) => { m = Math.max(0, Math.round(m || 0)); return m >= 60 ? `${Math.floor(m / 60)} ч ${String(m % 60).padStart(2, '0')} мин` : `${m} мин`; };
const PH = { loading: 'Укладка', seal: 'Пломба', weigh: 'Чек весовой', unloading: 'Выгрузка' };
const ZONE = { loading: 'Погрузка', unloading: 'Выгрузка' };

export async function mount(el, { order, user, api }) {
  el.innerHTML = '<p class="muted">Исполнение рейса: загрузка…</p>';
  let card;
  let track;
  try {
    [{ order: card }, track] = await Promise.all([api('GET', `/api/driver/orders/${order.id}`), api('GET', `/api/driver/orders/${order.id}/track`)]);
  } catch (e) {
    el.innerHTML = `<p class="muted">Исполнение рейса недоступно: ${esc(e.message)}</p>`;
    return;
  }
  const d = card.downtime;
  const last = track.points[track.points.length - 1];
  const delayed = track.points.filter((p) => p.delayed).length;
  el.innerHTML = `
    <div class="card" style="margin-top:12px">
      <h3>Исполнение рейса · водитель</h3>
      <p class="muted" style="margin:0 0 10px">Водитель ${card.acceptedAt ? `принял рейс ${t(card.acceptedAt)}` : 'ещё не принял рейс'}. GPS: ${track.points.length} точек${last ? `, последняя ${t(last.capturedAt)}` : ''}${delayed ? `, ${delayed} доставлено позже (офлайн)` : ''}.</p>
      ${d.zones.map((z) => `<div style="display:flex;justify-content:space-between;gap:8px;padding:6px 0;border-top:1px solid var(--line)"><span><b>${ZONE[z.zone]}</b> · ${z.inside ? `в зоне с ${t(z.enteredAt)}` : z.exitedAt ? `${t(z.enteredAt)} – ${t(z.exitedAt)}` : 'не было'}</span><span class="mono">${dur(z.minutes)}${z.line?.billableMinutes ? ` · сверх ${dur(z.line.billableMinutes)}` : ''}</span></div>`).join('')}
      <div style="display:flex;justify-content:space-between;padding:8px 0;border-top:1px dashed var(--line-2)"><span>Простой начислен (норматив ${dur(d.normMinutes)}, ${rub(d.ratePerHourKop)}/ч)</span><b class="mono">${rub(d.accrued.downtimeKop)}</b></div>
      ${d.forecast.downtimeKop > d.accrued.downtimeKop ? `<div class="muted" style="font-size:13px">Прогноз, пока машина в зоне: ${rub(d.forecast.downtimeKop)}</div>` : ''}
      ${card.photos.length ? `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:8px;margin-top:10px">${card.photos.map((p) => `<a href="${p.url}" target="_blank" rel="noopener" style="display:block;text-decoration:none"><img src="${p.url}" alt="${esc(PH[p.kind] || 'Фото')}" loading="lazy" style="width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:10px;display:block"><span class="muted" style="font-size:11.5px">${esc(PH[p.kind] || '')} · ${t(p.capturedAt)}</span></a>`).join('')}</div>` : '<p class="muted" style="margin:8px 0 0">Фото погрузки, пломб и весов ещё нет.</p>'}
      ${user?.role === 'carrier' ? '<p style="margin:10px 0 0"><a class="btn btn-primary" href="/driver/index.html">Открыть приложение водителя</a></p>' : ''}
    </div>`;
}
