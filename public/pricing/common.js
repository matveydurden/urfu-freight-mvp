// Общие помощники страниц pricing: справочники, выпадающие списки городов УрФО, блок вилки цены.
import { get, esc, rub } from '/ui/api.js';

let dictPromise;
export const dictionaries = () => (dictPromise ||= get('/api/pricing/dictionaries'));

export function cityOptions(dict, selected) {
  return dict.regions.map((r) => `<optgroup label="${esc(r.name)}">${r.cities.map((c) => `<option value="${c.id}" ${c.id === selected ? 'selected' : ''}>${esc(c.name)}${c.seasonal ? ' (зимник)' : ''}</option>`).join('')}</optgroup>`).join('');
}
export function metalOptions(dict, selected) {
  return dict.metals.map((m) => `<option value="${m.code}" ${m.code === selected ? 'selected' : ''}>${esc(m.name)}</option>`).join('');
}
export function regionOptions(dict, selected, empty = 'Все регионы') {
  return `<option value="">${esc(empty)}</option>` + dict.regions.map((r) => `<option value="${r.code}" ${r.code === selected ? 'selected' : ''}>${esc(r.name)}</option>`).join('');
}
export const BODY = { shalanda: 'Шаланда', tent_top: 'Тент (верх)', tent: 'Тент', bort: 'Борт' };
export const len = (x) => `${String(x).replace('.', ',')} м`;
export const stars = (r) => (r === null || r === undefined ? '<span class="small muted">нет оценок</span>' : `<span class="stars">★ ${Number(r).toFixed(1)}</span>`);

/** Тёмный блок вилки: min–max, рекомендованная, маршрут. */
export function forkBlock(q, { freightKop } = {}) {
  const pos = (v) => Math.max(0, Math.min(100, ((v - q.price_min_kop) / Math.max(1, q.price_max_kop - q.price_min_kop)) * 100));
  const mark = freightKop ?? q.recommended_kop;
  return `<div class="fork">
    <div><small>Рекомендованная вилка · ${esc(q.from.name)} → ${esc(q.to.name)}</small>
      <div class="big">${rub(q.price_min_kop)} <span>—</span> ${rub(q.price_max_kop)}</div></div>
    <div><div class="bar"><i style="left:${pos(mark)}%"></i></div>
      <div class="bar-legend"><span>min</span><span>${freightKop ? 'ваша ставка ' + rub(freightKop) : 'рекомендуем ' + rub(q.recommended_kop)}</span><span>max</span></div></div>
    <div class="meta">
      <span class="chip">${String(q.route.distance_km).replace('.', ',')} км</span>
      <span class="chip">${q.route.provider === 'local' ? `оценка: прямая ${String(q.route.air_km).replace('.', ',')} км × ${String(q.route.coefficient).replace('.', ',')}` : esc(q.route.provider)}</span>
      <span class="chip">${esc(BODY[q.spec.body_type])}${q.spec.body_explicit ? '' : ' или др.'} · ${len(q.spec.length_m)}</span>
      <span class="chip">${q.spec.weight_t} т · ${esc(q.metal.name)}</span>
      ${q.spec.need_koniki ? '<span class="chip">коники</span>' : ''}
      ${q.breakdown.min_order_applied ? '<span class="chip">минимальный заказ</span>' : ''}
    </div>
    ${(q.route.notes || []).map((n) => `<div class="small" style="color:#ffc9b3">${esc(n)}</div>`).join('')}
  </div>`;
}

export function tariffTable(rows, current) {
  return `<div class="table-wrap"><table class="tbl"><thead><tr><th>Тариф</th><th>Абонплата</th><th>Комиссия</th><th>С фрахта</th><th>Итого к оплате</th></tr></thead><tbody>
    ${rows.map((t) => `<tr ${t.code === current ? 'style="background:var(--signal-soft)"' : ''}><td><b>${esc(t.name)}</b>${t.code === current ? ' <span class="chip signal">ваш</span>' : ''}</td>
      <td class="money">${rub(t.monthly_fee_kop)}/мес</td><td class="money">${(t.commission_bp / 100).toLocaleString('ru-RU')}%</td>
      <td class="money">${rub(t.commission_kop)}</td><td class="money">${rub(t.total_kop)}</td></tr>`).join('')}</tbody></table></div>`;
}
