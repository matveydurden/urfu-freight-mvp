// Калькулятор «Вилка цены» (публичный): маршрут по городам УрФО, металл, вес, кузов → min–max и комиссии по тарифам.
import { post, esc, rub, toast } from '/ui/api.js';
import { dictionaries, cityOptions, metalOptions, forkBlock, tariffTable } from '/pricing/common.js';

const root = document.getElementById('root');
const qs = new URLSearchParams(location.search);

async function init() {
  const d = await dictionaries();
  root.innerHTML = `
  <div class="page-head"><div>
    <p class="kicker">Модуль 2 · калькулятор</p>
    <h1>Вилка цены на перевозку металла по УрФО</h1>
    <p>Рекомендованный диапазон фрахта по справочнику ставок: пробег (${d.route_provider.mode === 'mock' ? 'локальная оценка: расстояние по прямой × коэффициент дорог между регионами' : esc(d.route_provider.name)}), кузов и длина, тоннаж и вид металла. Водителю платформа бесплатна, комиссия — с заказчика по тарифу.</p>
  </div></div>
  <div class="pr-layout">
    <form class="card form" id="f">
      <div class="pr-row">
        <label class="field"><span>Откуда</span><select name="from_city" required>${cityOptions(d, qs.get('from') || 'ekb')}</select></label>
        <label class="field"><span>Куда</span><select name="to_city" required>${cityOptions(d, qs.get('to') || 'chel')}</select></label>
      </div>
      <div class="pr-row">
        <label class="field"><span>Металл</span><select name="metal">${metalOptions(d, qs.get('metal') || 'rebar')}</select></label>
        <label class="field"><span>Вес, т (до 25)</span><input name="weight_t" inputmode="decimal" value="${esc(qs.get('w') || '20')}" required /></label>
      </div>
      <div class="pr-row three">
        <label class="field"><span>Кузов</span><select name="body_type"><option value="">Авто по металлу</option>${Object.entries(d.bodies).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select></label>
        <label class="field"><span>Длина</span><select name="length_m"><option value="">Авто</option>${d.lengths.map((l) => `<option value="${l}">${String(l).replace('.', ',')} м</option>`).join('')}</select></label>
        <label class="check" style="align-self:end"><input type="checkbox" name="need_koniki" /> <span>Нужны коники</span></label>
      </div>
      <button class="btn btn-primary btn-lg" type="submit">Рассчитать вилку</button>
      <p class="small muted">Тарифы: «Старт» 0 ₽ + 3%, «Бизнес» 39 000 ₽/мес + 1,5% (выгоднее от ${rub(d.break_even_kop.start_business)} фрахта в месяц), «Корп» 79 000 ₽/мес + 1% (от ${rub(d.break_even_kop.business_corp)}).</p>
    </form>
    <div id="out"><div class="empty">Выберите маршрут и груз</div></div>
  </div>`;
  const f = root.querySelector('#f');
  f.addEventListener('submit', (e) => { e.preventDefault(); calc(f); });
  f.addEventListener('change', () => calc(f));
  calc(f);
}

async function calc(f) {
  const out = root.querySelector('#out');
  const body = { from_city: f.from_city.value, to_city: f.to_city.value, metal: f.metal.value, weight_t: f.weight_t.value, body_type: f.body_type.value || undefined, length_m: f.length_m.value || undefined, need_koniki: f.need_koniki.checked };
  try {
    const q = await post('/api/pricing/quote', body);
    const link = `/pricing/order.html?from=${q.from.id}&to=${q.to.id}&metal=${q.metal.code}&w=${q.spec.weight_t}${body.body_type ? '&body=' + body.body_type : ''}${body.length_m ? '&len=' + body.length_m : ''}`;
    out.innerHTML = `${forkBlock(q)}
      <section class="card" style="margin-top:16px">
        <div class="card-head"><h2>Комиссия платформы</h2><span class="small muted">с рекомендованной ставки ${rub(q.recommended_kop)}</span></div>
        ${tariffTable(q.tariffs.recommended)}
        <dl class="kv2" style="margin-top:14px">
          <dt>Ставка, ₽/км</dt><dd>${rub(q.breakdown.rate_min_kop_per_km, true)} — ${rub(q.breakdown.rate_max_kop_per_km, true)}${q.breakdown.corridor_region ? ` (регион ${esc(q.breakdown.corridor_region)})` : ' (УрФО)'}</dd>
          <dt>Коэффициенты</dt><dd>металл × ${q.breakdown.metal_coef}, тоннаж × ${q.breakdown.tonnage_coef}</dd>
          <dt>Минимальный заказ</dt><dd>${rub(q.breakdown.min_order_kop)}</dd>
        </dl>
      </section>
      <div class="btn-row" style="margin-top:16px"><a class="btn btn-ink btn-lg" href="${link}">Создать заявку с этой вилкой →</a></div>`;
  } catch (e) {
    out.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
    if (e.status >= 500) toast(e.message, 'bad');
  }
}

init().catch((e) => { root.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; });
