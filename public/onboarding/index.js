// Регистрация (перевозчик 0 ₽ / заказчик) с подтверждением телефона, автопроверкой ИНН и opt-in 152-ФЗ,
// а для вошедших — профиль: чек-лист модерации, согласие (отзыв), машины и фото СТС.
import { get, post, esc, rub, dt, toast, me, BODY } from '/ui/api.js';

const root = document.getElementById('root');
const qs = new URLSearchParams(location.search);
const S = { kind: qs.get('kind') === 'customer' ? 'customer' : 'carrier', invite: qs.get('invite'), inviteInfo: null, phoneToken: null, phone: null, kyc: null, meta: null, regions: {} };
const VAT = { vat: 'с НДС', no_vat: 'без НДС' };
const COMPANY = { active: 'Действует', liquidating: 'Ликвидация', liquidated: 'Ликвидирована', bankrupt: 'Банкротство', reorganizing: 'Реорганизация', unknown: 'Не определён' };
const KYC = { passed: ['ok', 'Проверка пройдена'], manual_review: ['warn', 'Ручная проверка'], failed: ['bad', 'Не пройдена'], pending: ['', 'Не проверено'] };
const MOD = { approved: ['ok', 'Одобрен'], pending: ['warn', 'На модерации'], rejected: ['bad', 'Отклонён'] };
const chip = ([cls, label]) => `<span class="chip ${cls}">${esc(label)}</span>`;

async function init() {
  const [user, meta, core] = await Promise.all([me(), get('/api/onboarding/meta'), get('/api/meta').catch(() => ({ regions: {} }))]);
  S.meta = meta;
  S.regions = core.regions || {};
  if (user && (user.role === 'carrier' || user.role === 'customer')) return renderProfile();
  if (user) {
    root.innerHTML = `<div class="page-head"><div><p class="kicker">Модуль 1 · онбординг</p><h1>Регистрация участников</h1><p>Вы вошли как «${esc(user.roleLabel)}». Регистрация открыта для новых перевозчиков и заказчиков без входа.</p></div>
      ${user.role === 'admin' ? '<a class="btn btn-ink" href="/onboarding/admin.html">Импорт и модерация</a>' : ''}</div>`;
    return;
  }
  if (S.invite) {
    try { S.inviteInfo = await get(`/api/onboarding/invite/${encodeURIComponent(S.invite)}`); S.kind = S.inviteInfo.org.kind; } catch (e) { S.inviteInfo = { valid: false, reason: e.message }; }
  }
  renderRegister();
}

// ---------------- регистрация ----------------
function regionOptions(sel) {
  return Object.entries(S.regions).map(([code, name]) => `<option value="${code}" ${String(sel) === code ? 'selected' : ''}>${esc(name)}</option>`).join('');
}

function renderRegister() {
  const inv = S.inviteInfo;
  const carrier = S.kind === 'carrier';
  const c = S.meta.consent;
  root.innerHTML = `
  <div class="page-head"><div>
    <p class="kicker">Модуль 1 · регистрация и KYC</p>
    <h1>${carrier ? 'Регистрация перевозчика — 0 ₽' : 'Регистрация заказчика'}</h1>
    <p>${carrier ? 'ИП или ООО с машиной: проверка ИНН автоматически, затем карточка машины и фото СТС. После модерации профиль появится в каталоге перевозчиков УрФО.' : 'Металлобаза или дропшиппер: заявки по региону с вилкой цены, выбор водителя за 5 минут.'}</p>
  </div>
  ${inv ? '' : `<div class="seg" role="group" aria-label="Тип участника">
    <button type="button" data-kind="carrier" aria-pressed="${carrier}">Я перевозчик</button>
    <button type="button" data-kind="customer" aria-pressed="${!carrier}">Я заказчик</button></div>`}
  </div>
  ${inv ? (inv.valid
    ? `<div class="notice ok" style="margin-bottom:16px">Приглашение для <b>${esc(inv.org.name)}</b> (ИНН ${esc(inv.org.inn_masked)}). ИНН уже известен — подтвердите телефон и дайте согласие.</div>`
    : `<div class="notice bad" style="margin-bottom:16px">${esc(inv.reason || 'Приглашение недействительно')}. <a href="/onboarding/index.html">Зарегистрироваться без приглашения</a></div>`) : ''}
  <div class="onb-hero">
    <form class="card form onb-steps" id="reg" novalidate>
      <section class="onb-step" id="stPhone">
        <h3>Телефон</h3>
        <div class="onb-inline">
          <label class="field"><span>Мобильный</span><input name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="+7 912 000-00-00" required /></label>
          <button class="btn btn-ink" type="button" id="btnOtp">Получить код</button>
        </div>
        <div class="onb-inline hidden" id="otpRow">
          <label class="field"><span>Код из SMS</span><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" /></label>
          <button class="btn btn-ink" type="button" id="btnVerify">Подтвердить</button>
        </div>
        <p class="dev-hint hidden" id="devCode"></p>
      </section>

      <section class="onb-step" id="stOrg">
        <h3>${carrier ? 'ИП / ООО' : 'Организация'}</h3>
        ${inv?.valid ? '' : `<div class="onb-inline">
          <label class="field"><span>ИНН (10 цифр — юрлицо, 12 — ИП)</span><input name="inn" inputmode="numeric" maxlength="12" required /></label>
          <button class="btn btn-ghost" type="button" id="btnInn">Проверить</button>
        </div>
        <div id="kyc"></div>
        <label class="field"><span>Наименование (если проверка не нашла)</span><input name="name" maxlength="300" /></label>`}
        <div class="onb-row">
          <label class="field"><span>Регион</span><select name="region_code" required><option value="">Выберите…</option>${regionOptions(inv?.org?.region_code || '')}</select></label>
          <label class="field"><span>Город</span><input name="city" value="${esc(inv?.org?.city || '')}" maxlength="80" /></label>
        </div>
        <div class="onb-row">
          <label class="field"><span>ФИО контактного лица</span><input name="full_name" autocomplete="name" required maxlength="120" /></label>
          <label class="field"><span>E-mail (необязательно)</span><input name="email" type="email" autocomplete="email" /></label>
        </div>
      </section>

      ${carrier ? `<section class="onb-step">
        <h3>Машина</h3>
        <div class="onb-row three">
          <label class="field"><span>Кузов</span><select name="body_type"><option value="shalanda">Шаланда</option><option value="tent_top">Тент (верхняя загрузка)</option></select></label>
          <label class="field"><span>Длина кузова</span><select name="length_m"><option value="13.6">13,6 м</option><option value="12">12 м</option><option value="6">6 м</option></select></label>
          <label class="field"><span>Грузоподъёмность, т</span><input name="capacity_t" inputmode="decimal" value="20" /></label>
        </div>
        <div class="onb-row">
          <label class="field"><span>Госномер</span><input name="reg_number" placeholder="А123ВС 196" maxlength="12" /></label>
          <label class="check" style="align-self:end"><input type="checkbox" name="has_koniki" /> <span>Есть коники (для труб и длинномера)</span></label>
        </div>
        <div class="field"><span>Регионы работы</span><div class="chips-pick">${Object.entries(S.regions).map(([code, name]) => `<label><input type="checkbox" name="regions" value="${code}" />${esc(name.replace(' область', ' обл.').replace('Ханты-Мансийский АО — Югра', 'ХМАО').replace('Ямало-Ненецкий АО', 'ЯНАО'))}</label>`).join('')}</div></div>
        <p class="small muted">Фото СТС загрузите в профиле сразу после регистрации — без него модерация невозможна.</p>
      </section>` : `<section class="onb-step">
        <h3>Тариф</h3>
        <div class="tariffs">
          ${[['start', 'Старт', '0 ₽/мес', '3% с рейса'], ['business', 'Бизнес', '39 000 ₽/мес', '1,5% с рейса'], ['corp', 'Корп', '79 000 ₽/мес', '1% с рейса']].map(([v, n, p, c], i) => `
          <label class="tariff"><input type="radio" name="tariff" value="${v}" ${i === 0 ? 'checked' : ''} /><b>${n}</b><span class="price">${p}</span><span class="small muted">+ ${c}</span></label>`).join('')}
        </div>
        <p class="small muted">Бизнес выгоднее Старта при обороте фрахта от 2,6 млн ₽/мес, Корп — от 8 млн ₽/мес.</p>
      </section>`}

      <section class="onb-step">
        <h3>Согласие на обработку персональных данных</h3>
        <div class="consent-box">
          <details><summary><b>${esc(c.title)}</b> <span class="chip mono">${esc(c.version)}</span></summary><div class="consent-text">${esc(c.text)}</div></details>
          <label class="check"><input type="checkbox" name="consent" /> <span>Я прочитал(а) текст и даю согласие на обработку персональных данных${carrier ? ' и размещение профиля в каталоге перевозчиков' : ''} (152-ФЗ)</span></label>
        </div>
      </section>

      <div class="btn-row"><button class="btn btn-primary btn-lg" type="submit" id="btnSubmit" ${inv && !inv.valid ? 'disabled' : ''}>Зарегистрироваться</button><span class="small muted" id="submitHint">Сначала подтвердите телефон</span></div>
    </form>

    <aside class="card flat sticky">
      <h3>Как это работает</h3>
      <ul class="checklist">
        <li class="ok">Регистрация перевозчика бесплатна: 0 ₽, без абонплаты и комиссии</li>
        <li>ИНН проверяется автоматически (${esc(S.meta.innProvider.mode === 'mock' ? 'демо-режим: мок Контур.Фокус / DaData' : S.meta.innProvider.name)}): статус, долги, НДС</li>
        <li>Карточка машины и фото СТС</li>
        <li>Модерация администратором</li>
        <li>Профиль в каталоге — только с вашим согласием; отзыв в один клик</li>
      </ul>
    </aside>
  </div>`;

  root.querySelectorAll('[data-kind]').forEach((b) => b.addEventListener('click', () => { S.kind = b.dataset.kind; S.kyc = null; renderRegister(); }));
  const f = root.querySelector('#reg');
  f.querySelector('#btnOtp').addEventListener('click', async () => {
    try {
      const r = await post('/api/auth/otp/request', { phone: f.phone.value });
      root.querySelector('#otpRow').classList.remove('hidden');
      if (r.devCode) { const h = root.querySelector('#devCode'); h.textContent = `Демо-режим: код ${r.devCode} (в бою придёт SMS)`; h.classList.remove('hidden'); f.code.value = r.devCode; }
      f.code.focus();
    } catch (e) { toast(e.message, 'bad'); }
  });
  f.querySelector('#btnVerify').addEventListener('click', async () => {
    try {
      const r = await post('/api/auth/otp/verify', { phone: f.phone.value, code: f.code.value });
      if (r.registered) { toast('Этот телефон уже зарегистрирован — вход выполнен', 'ok'); location.href = '/onboarding/index.html'; return; }
      S.phoneToken = r.phoneToken;
      S.phone = f.phone.value;
      root.querySelector('#stPhone').classList.add('done');
      root.querySelector('#otpRow').classList.add('hidden');
      root.querySelector('#devCode').classList.add('hidden');
      f.phone.readOnly = true;
      root.querySelector('#btnOtp').disabled = true;
      root.querySelector('#submitHint').textContent = 'Телефон подтверждён';
      toast('Телефон подтверждён', 'ok');
    } catch (e) { toast(e.message, 'bad'); }
  });
  f.querySelector('#btnInn')?.addEventListener('click', () => checkInn(f));
  f.inn?.addEventListener('change', () => checkInn(f));
  f.addEventListener('submit', (e) => { e.preventDefault(); submit(f); });
}

function kycCard(k) {
  return `<div class="kyc-card">
    <div class="btn-row">${chip(KYC[k.kyc_status] || KYC.pending)} <span class="chip mono">${esc(k.provider)}</span></div>
    <dl class="kv">
      <dt>Наименование</dt><dd>${esc(k.name || '—')}</dd>
      <dt>Статус</dt><dd>${esc(COMPANY[k.company_status] || '—')}</dd>
      <dt>НДС</dt><dd>${esc(VAT[k.vat] || 'не определён')}</dd>
      <dt>Долги</dt><dd>${k.debts_kop === null ? 'нет данных' : rub((k.debts_kop || 0) + (k.penalties_kop || 0))}</dd>
      ${k.okved_main ? `<dt>ОКВЭД</dt><dd>${esc(k.okved_main)}</dd>` : ''}
    </dl>
    ${[...(k.reasons || []), ...(k.warnings || [])].map((w) => `<div class="small ${k.kyc_status === 'failed' ? '' : 'muted'}">• ${esc(w)}</div>`).join('')}
  </div>`;
}

async function checkInn(f) {
  const box = root.querySelector('#kyc');
  if (!f.inn.value.trim()) return;
  box.innerHTML = '<div class="muted small">Проверяем…</div>';
  try {
    S.kyc = await post('/api/onboarding/inn/check', { inn: f.inn.value, kind: S.kind });
    box.innerHTML = kycCard(S.kyc);
    if (S.kyc.name && !f.name.value) f.name.value = S.kyc.name;
    if (S.kyc.region_code && !f.region_code.value && S.regions[S.kyc.region_code]) f.region_code.value = S.kyc.region_code;
    if (S.kyc.city && !f.city.value) f.city.value = S.kyc.city;
    root.querySelector('#stOrg').classList.toggle('done', S.kyc.kyc_status !== 'failed');
  } catch (e) { box.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; }
}

async function submit(f) {
  if (!S.phoneToken) return toast('Подтвердите телефон кодом', 'bad');
  if (!f.consent.checked) return toast('Без согласия на обработку ПДн регистрация невозможна (152-ФЗ)', 'bad');
  const body = {
    kind: S.kind, phoneToken: S.phoneToken, invite: S.inviteInfo?.valid ? S.invite : undefined,
    inn: f.inn?.value, name: f.name?.value, region_code: f.region_code.value || undefined, city: f.city.value || undefined,
    full_name: f.full_name.value, email: f.email.value || undefined,
    consent: { accepted: true, version: S.meta.consent.version },
  };
  if (S.kind === 'carrier') {
    const regions = [...f.querySelectorAll('input[name=regions]:checked')].map((x) => x.value);
    body.regions = regions.length ? regions : f.region_code.value ? [f.region_code.value] : [];
    body.vehicle = { body_type: f.body_type.value, length_m: f.length_m.value, capacity_t: f.capacity_t.value, has_koniki: f.has_koniki.checked, reg_number: f.reg_number.value || undefined, regions: body.regions };
  } else body.tariff = f.querySelector('input[name=tariff]:checked')?.value;
  const btn = root.querySelector('#btnSubmit');
  btn.disabled = true;
  try {
    await post('/api/onboarding/register', body);
    toast('Готово! Профиль создан', 'ok');
    await me(true);
    location.href = '/onboarding/index.html';
  } catch (e) { toast(e.message, 'bad'); btn.disabled = false; }
}

// ---------------- профиль ----------------
async function renderProfile() {
  let p;
  try { p = await get('/api/onboarding/me'); } catch (e) { root.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; return; }
  const o = p.org;
  const carrier = o.kind === 'carrier';
  const cl = p.checklist;
  root.innerHTML = `
  <div class="page-head"><div>
    <p class="kicker">${carrier ? 'Профиль перевозчика' : 'Профиль заказчика'} · ИНН ${esc(o.inn)}</p>
    <h1>${esc(o.short_name || o.name)}</h1>
    <div class="btn-row">${chip(MOD[o.moderation_status] || MOD.pending)} ${chip(KYC[o.kyc_status] || KYC.pending)}
      ${carrier ? (p.in_catalog ? '<span class="chip ok">В каталоге</span>' : '<span class="chip">Не в каталоге</span>') : `<span class="chip info">Тариф «${esc({ start: 'Старт', business: 'Бизнес', corp: 'Корп' }[o.tariff] || o.tariff)}»</span>`}
      ${o.status === 'blocked' ? '<span class="chip bad">Заблокирован</span>' : ''}</div>
  </div>
  ${carrier ? '' : '<a class="btn btn-primary" href="/pricing/order.html">Создать заявку</a>'}
  </div>
  ${o.moderation_status === 'rejected' && o.moderation_note ? `<div class="notice bad" style="margin-bottom:16px">Модерация отклонила профиль: ${esc(o.moderation_note)}</div>` : ''}
  <div class="grid-2">
    <div class="grid">
      <section class="card">
        <h2>${carrier ? 'Путь в каталог' : 'Статус профиля'}</h2>
        <ul class="checklist">
          <li class="${cl.consent ? 'ok' : ''}">Согласие на обработку ПДн (152-ФЗ)</li>
          <li class="${cl.kyc ? 'ok' : ''}">Автопроверка ИНН</li>
          ${carrier ? `<li class="${cl.vehicle_with_sts ? 'ok' : ''}">Машина с фото СТС</li>` : ''}
          <li class="${cl.moderation ? 'ok' : ''}">Модерация администратором</li>
          ${carrier ? `<li class="${p.in_catalog ? 'ok' : ''}">Профиль виден заказчикам в каталоге</li>` : ''}
        </ul>
      </section>
      <section class="card">
        <div class="card-head"><h2>Проверка по ИНН</h2>${p.kyc ? `<span class="small muted">${dt(p.kyc.checked_at)}</span>` : ''}</div>
        ${p.kyc ? kycCard(p.kyc) : '<div class="empty">Проверка не выполнялась</div>'}
      </section>
      <section class="card" id="consentCard">
        <h2>Согласие 152-ФЗ</h2>
        ${p.consent ? `<p>Действует с ${dt(p.consent.given_at)} · версия текста <span class="chip mono">${esc(p.consent.version)}</span></p>
          <p class="small muted">Хранится версия и SHA-256 текста, время и хэш IP-адреса (сам IP не сохраняется). После отзыва профиль ${carrier ? 'сразу скрывается из каталога и не подбирается в новые рейсы' : 'не используется в новых заявках'}; документы исполненных рейсов хранятся по закону.</p>
          <div class="onb-inline"><label class="field"><span>Причина (необязательно)</span><input id="revokeReason" maxlength="300" /></label><button class="btn btn-danger" id="btnRevoke" type="button">Отозвать согласие</button></div>`
        : `<div class="notice warn">Согласие отозвано — ${carrier ? 'профиль не показывается в каталоге' : 'новые заявки недоступны'}.</div>
          <details style="margin-top:10px"><summary>${esc(S.meta.consent.title)} <span class="chip mono">${esc(S.meta.consent.version)}</span></summary><div class="consent-text">${esc(S.meta.consent.text)}</div></details>
          <label class="check" style="margin-top:10px"><input type="checkbox" id="consentAgain" /> <span>Даю согласие повторно</span></label>
          <button class="btn btn-primary" id="btnConsent" type="button" style="margin-top:10px">Подтвердить согласие</button>`}
        <details style="margin-top:12px"><summary class="small">История согласий (${p.consents.length})</summary>
          <div class="table-wrap" style="margin-top:8px"><table class="tbl"><thead><tr><th>Версия</th><th>Дано</th><th>Отозвано</th></tr></thead><tbody>
          ${p.consents.map((c) => `<tr><td class="mono">${esc(c.text_version)}</td><td>${dt(c.given_at)}</td><td>${c.revoked_at ? dt(c.revoked_at) : '—'}</td></tr>`).join('')}</tbody></table></div></details>
      </section>
    </div>
    ${carrier ? `<div class="grid"><section class="card">
      <div class="card-head"><h2>Машины</h2><span class="small muted">JPG, PNG, WEBP или PDF до 4 МБ</span></div>
      <div id="vehicles">${p.vehicles.length ? p.vehicles.map(vehRow).join('') : '<div class="empty">Добавьте машину</div>'}</div>
    </section>
    <section class="card"><h2>Добавить машину</h2>
      <form class="form" id="addVeh">
        <div class="onb-row three">
          <label class="field"><span>Кузов</span><select name="body_type"><option value="shalanda">Шаланда</option><option value="tent_top">Тент (верх)</option></select></label>
          <label class="field"><span>Длина</span><select name="length_m"><option value="13.6">13,6 м</option><option value="12">12 м</option><option value="6">6 м</option></select></label>
          <label class="field"><span>Тоннаж, т</span><input name="capacity_t" inputmode="decimal" value="20" /></label>
        </div>
        <div class="onb-row"><label class="field"><span>Госномер</span><input name="reg_number" maxlength="12" /></label>
          <label class="check" style="align-self:end"><input type="checkbox" name="has_koniki" /> <span>Коники</span></label></div>
        <div class="field"><span>Регионы работы</span><div class="chips-pick">${Object.entries(S.regions).map(([code, name]) => `<label><input type="checkbox" name="regions" value="${code}" ${code === o.region_code ? 'checked' : ''}/>${esc(code)} · ${esc(name.split(' ')[0])}</label>`).join('')}</div></div>
        <button class="btn btn-ink" type="submit">Добавить</button>
      </form></section></div>` : `<section class="card"><h2>Реквизиты</h2><div class="kyc-card"><dl class="kv">
      <dt>Наименование</dt><dd>${esc(o.name)}</dd><dt>ИНН / КПП</dt><dd>${esc(o.inn)}${o.kpp ? ' / ' + esc(o.kpp) : ''}</dd><dt>НДС</dt><dd>${esc(VAT[o.tax_regime] || '—')}</dd>
      <dt>Регион</dt><dd>${esc(S.regions[o.region_code] || o.region_code || '—')}${o.city ? ', ' + esc(o.city) : ''}</dd><dt>Контакт</dt><dd>${esc(o.contact_name || '—')}</dd></dl></div></section>`}
  </div>`;

  root.querySelector('#btnRevoke')?.addEventListener('click', async () => {
    if (!confirm(carrier ? 'Отозвать согласие? Профиль сразу пропадёт из каталога и не будет подбираться в рейсы.' : 'Отозвать согласие?')) return;
    try { await post('/api/onboarding/me/consent/revoke', { reason: root.querySelector('#revokeReason').value || undefined }); toast('Согласие отозвано', 'ok'); renderProfile(); } catch (e) { toast(e.message, 'bad'); }
  });
  root.querySelector('#btnConsent')?.addEventListener('click', async () => {
    if (!root.querySelector('#consentAgain').checked) return toast('Отметьте согласие', 'bad');
    try { await post('/api/onboarding/me/consent', { accepted: true, version: S.meta.consent.version }); toast('Согласие зафиксировано', 'ok'); renderProfile(); } catch (e) { toast(e.message, 'bad'); }
  });
  root.querySelectorAll('input[data-sts]').forEach((inp) => inp.addEventListener('change', () => uploadSts(inp.dataset.sts, inp.files[0])));
  root.querySelector('#addVeh')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await post('/api/onboarding/me/vehicles', { body_type: f.body_type.value, length_m: f.length_m.value, capacity_t: f.capacity_t.value, has_koniki: f.has_koniki.checked, reg_number: f.reg_number.value || undefined, regions: [...f.querySelectorAll('input[name=regions]:checked')].map((x) => x.value) });
      toast('Машина добавлена — загрузите СТС', 'ok');
      renderProfile();
    } catch (err) { toast(err.message, 'bad'); }
  });
}

const VSTAT = { verified: ['ok', 'Проверена'], pending: ['warn', 'Ждёт проверки'], rejected: ['bad', 'Отклонена'] };
function vehRow(v) {
  return `<div class="veh"><div>
      <b>${esc(BODY[v.body_type] || v.body_type)} · ${String(v.length_m).replace('.', ',')} м · ${String(v.capacity_t).replace('.', ',')} т</b>
      <div class="spec">${esc(v.reg_number || 'без номера')}${v.has_koniki ? ' · коники' : ''} · регионы ${esc((v.regions || []).join(', ') || '—')}</div>
      <div class="btn-row" style="margin-top:6px">${chip(VSTAT[v.verification_status] || VSTAT.pending)} ${v.has_sts ? '<span class="chip ok">СТС загружен</span>' : '<span class="chip bad">Нет СТС</span>'}</div>
      ${v.verification_note && v.verification_status === 'rejected' ? `<div class="small" style="color:var(--bad)">${esc(v.verification_note)}</div>` : ''}
    </div>
    <label class="btn btn-ghost btn-sm file-btn">${v.has_sts ? 'Заменить СТС' : 'Загрузить СТС'}<input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" data-sts="${v.id}" /></label></div>`;
}

async function uploadSts(id, file) {
  if (!file) return;
  if (file.size > 4 * 1024 * 1024) return toast('Файл больше 4 МБ', 'bad');
  try {
    const res = await fetch(`/api/onboarding/me/vehicles/${id}/sts`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
    toast('СТС загружен — ждёт проверки администратором', 'ok');
    renderProfile();
  } catch (e) { toast(e.message, 'bad'); }
}

init().catch((e) => { root.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; });
