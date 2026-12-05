// Панель pricing в карточке рейса (кабинет ядра): вилка и ставка, маршрут, подбор; до резерва — смена водителя.
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rub = (kop) => (kop === null || kop === undefined ? '—' : `${Math.round(Number(kop) / 100).toLocaleString('ru-RU')} ₽`);
const BODY = { shalanda: 'Шаланда', tent_top: 'Тент (верх)', tent: 'Тент', bort: 'Борт' };
const METAL = { rebar: 'Арматура', sheet: 'Лист', coil: 'Рулон', pipe: 'Трубы', beam: 'Балка, швеллер', profile: 'Уголок, профиль', wire: 'Катанка' };

export async function mount(el, { order: o, user, api, refresh }) {
  const p = o.meta?.pricing;
  const m = o.meta?.match;
  const hasFork = o.price_min_kop && o.price_max_kop;
  const pos = hasFork ? Math.max(0, Math.min(100, ((o.freight_kop - o.price_min_kop) / Math.max(1, o.price_max_kop - o.price_min_kop)) * 100)) : 0;
  const canChange = user?.role === 'customer' && o.status === 'created' && o.metal_type;
  el.innerHTML = `<link rel="stylesheet" href="/pricing/pricing.css" />
    <div class="card-head"><div><p class="kicker">Вилка цены и подбор</p><h3>${esc(o.from_city)} → ${esc(o.to_city)}${o.distance_km ? ` · ${String(o.distance_km).replace('.', ',')} км` : ''}</h3></div>
      ${canChange ? '<button class="btn btn-ghost btn-sm" data-change>Сменить водителя</button>' : ''}</div>
    ${hasFork ? `<div class="bar"><i style="left:${pos}%"></i></div><div class="bar-legend"><span>${rub(o.price_min_kop)}</span><span>ставка ${rub(o.freight_kop)}</span><span>${rub(o.price_max_kop)}</span></div>` : ''}
    <dl class="kv2" style="margin-top:12px">
      ${o.metal_type ? `<dt>Груз</dt><dd>${esc(METAL[o.metal_type] || o.metal_type)}${o.cargo_weight_t ? ` · ${o.cargo_weight_t} т` : ''}</dd>` : ''}
      ${o.body_type ? `<dt>Машина</dt><dd>${esc(BODY[o.body_type] || o.body_type)}${o.length_m ? ` · ${String(o.length_m).replace('.', ',')} м` : ''}${o.need_koniki ? ' · коники' : ''}</dd>` : ''}
      ${o.route_provider ? `<dt>Маршрут</dt><dd>${o.route_provider === 'local' ? 'локальная оценка (прямая × коэффициент дорог)' : esc(o.route_provider)}</dd>` : ''}
      ${p?.breakdown ? `<dt>Ставка</dt><dd>${rub(p.breakdown.rate_min_kop_per_km)}–${rub(p.breakdown.rate_max_kop_per_km)}/км × металл ${p.breakdown.metal_coef} × тоннаж ${p.breakdown.tonnage_coef}</dd>` : ''}
      ${m ? `<dt>Подбор</dt><dd>${Math.round(m.score)} баллов из 100 — ${esc((m.reasons || []).join(', '))}</dd>` : ''}
    </dl>
    <div data-cands></div>`;
  el.querySelector('[data-change]')?.addEventListener('click', async () => {
    const box = el.querySelector('[data-cands]');
    box.innerHTML = '<div class="muted small">Подбираем…</div>';
    try {
      const r = await api('GET', `/api/pricing/orders/${o.id}/candidates`);
      box.innerHTML = r.candidates.map((c) => `<div class="cand" style="cursor:default"><span class="rank">${Math.round(c.score)}</span>
        <span><b>${esc(c.name)}</b><div class="small muted">${esc(BODY[c.vehicle.body_type])} ${String(c.vehicle.length_m).replace('.', ',')} м · ${c.vehicle.capacity_t} т · ${esc(c.reasons.join(', '))}</div></span>
        ${c.org_id === o.carrier_org_id ? '<span class="chip ok">выбран</span>' : `<button class="btn btn-ink btn-sm" data-pick="${esc(c.vehicle.driver_user_id)}" data-veh="${esc(c.vehicle.id)}">Выбрать</button>`}</div>`).join('') || '<div class="empty">Нет подходящих водителей</div>';
      box.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('click', async () => {
        try { await api('POST', `/api/pricing/orders/${o.id}/select`, { driver_user_id: b.dataset.pick, vehicle_id: b.dataset.veh }); refresh(); } catch (e) { box.insertAdjacentHTML('afterbegin', `<div class="notice bad">${esc(e.message)}</div>`); }
      }));
    } catch (e) { box.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; }
  });
}
