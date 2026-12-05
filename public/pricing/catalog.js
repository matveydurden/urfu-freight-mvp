// Каталог водителей УрФО (заказчик, админ): только профили с opt-in согласием и одобренной модерацией.
import { get, esc } from '/ui/api.js';
import { dictionaries, regionOptions, metalOptions, BODY, len, stars } from '/pricing/common.js';

const root = document.getElementById('root');
const KYC = { passed: ['ok', 'ИНН проверен'], manual_review: ['warn', 'ИНН: ручная проверка'] };

async function init() {
  const d = await dictionaries();
  root.innerHTML = `
  <div class="page-head"><div>
    <p class="kicker">Модуль 2 · региональный каталог</p>
    <h1>Каталог водителей УрФО</h1>
    <p>Только перевозчики, которые дали согласие на размещение (152-ФЗ) и прошли модерацию: проверка ИНН, машина с подтверждённым СТС. Контакты — после выбора в заявке.</p>
  </div><a class="btn btn-primary" href="/pricing/order.html">Новая заявка</a></div>
  <form class="card filters" id="f">
    <label class="field"><span>Регион</span><select name="region">${regionOptions(d, '')}</select></label>
    <label class="field"><span>Металл</span><select name="metal"><option value="">Любой</option>${metalOptions(d, '')}</select></label>
    <label class="field"><span>Кузов</span><select name="body_type"><option value="">Любой</option>${Object.entries(d.bodies).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select></label>
    <label class="field"><span>Длина от</span><select name="length_m"><option value="">Любая</option>${d.lengths.map((l) => `<option value="${l}">${len(l)}</option>`).join('')}</select></label>
    <label class="field"><span>Тоннаж от, т</span><input name="min_capacity_t" inputmode="decimal" placeholder="—" /></label>
    <label class="check" style="align-self:center"><input type="checkbox" name="koniki" /> <span>С кониками</span></label>
  </form>
  <p class="small muted" id="count" style="margin:12px 0"></p>
  <div class="cat-grid" id="list"></div>`;
  const f = root.querySelector('#f');
  f.addEventListener('change', () => load(f, d));
  f.addEventListener('submit', (e) => { e.preventDefault(); load(f, d); });
  load(f, d);
}

async function load(f, d) {
  const p = new URLSearchParams();
  for (const k of ['region', 'metal', 'body_type', 'length_m', 'min_capacity_t']) if (f[k].value) p.set(k, f[k].value);
  if (f.koniki.checked) p.set('koniki', '1');
  const list = root.querySelector('#list');
  try {
    const { carriers } = await get(`/api/pricing/catalog?${p}`);
    root.querySelector('#count').textContent = `Найдено перевозчиков: ${carriers.length}`;
    const regionName = (c) => d.regions.find((r) => r.code === c)?.name || c;
    list.innerHTML = carriers.length ? carriers.map((c) => `<article class="carrier">
      <div class="card-head" style="margin:0"><div><h3>${esc(c.name)}</h3><div class="sub">${esc(c.city || '')}${c.city ? ', ' : ''}${esc(regionName(c.region_code))}</div></div>${stars(c.rating)}</div>
      <div class="btn-row">${KYC[c.kyc_status] ? `<span class="chip ${KYC[c.kyc_status][0]}">${KYC[c.kyc_status][1]}</span>` : ''}
        <span class="chip">${c.tax_regime === 'vat' ? 'с НДС' : c.tax_regime === 'no_vat' ? 'без НДС' : 'НДС ?'}</span>
        <span class="chip">${c.legal_form === 'IP' ? 'ИП' : 'ООО'}</span>${c.trips_done ? `<span class="chip">${c.trips_done} рейсов</span>` : ''}</div>
      ${c.vehicles.map((v) => `<div class="vchip"><span class="chip ink">${esc(BODY[v.body_type])} · ${len(v.length_m)} · ${v.capacity_t} т</span>${v.has_koniki ? '<span class="chip">коники</span>' : ''}<span class="chip mono">${esc(v.regions.join(' · '))}</span></div>`).join('')}
    </article>`).join('') : '<div class="empty">Под фильтры никого нет — ослабьте условия</div>';
  } catch (e) { list.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; }
}

init().catch((e) => { root.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; });
