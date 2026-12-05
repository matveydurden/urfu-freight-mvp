// Админ онбординга: импорт CSV с invite-ссылками, очередь модерации, карточка профиля (KYC, согласия, СТС).
import { get, post, esc, rub, dt, toast, BODY } from '/ui/api.js';

const TABS = [['pending', 'На модерации'], ['approved', 'Одобрены'], ['rejected', 'Отклонены'], ['imported', 'Приглашены'], ['blocked', 'Заблокированы'], ['all', 'Все']];
const KYC = { passed: ['ok', 'пройдена'], manual_review: ['warn', 'ручная'], failed: ['bad', 'не пройдена'], pending: ['', 'нет'] };
const MOD = { approved: ['ok', 'одобрен'], pending: ['warn', 'ждёт'], rejected: ['bad', 'отклонён'] };
const COMPANY = { active: 'Действует', liquidating: 'Ликвидация', liquidated: 'Ликвидирована', bankrupt: 'Банкротство', reorganizing: 'Реорганизация', unknown: 'Не определён' };
const chip = ([c, l]) => `<span class="chip ${c}">${esc(l)}</span>`;
let tab = 'pending';
let source = 'registry';
let current = null;

// ---------- импорт ----------
const SAMPLE = 'ИНН;Наименование;ОКВЭД;Телефон;Email;Регион;Город;Контакт\n'
  + '6671000017;ООО «Пример-Транс» (вымышл.);49.41;+7 912 000-00-11;;Свердловская область;Екатеринбург;Иванов И. И.\n'
  + '7451000038;ООО «Пример-Склад» (вымышл.);52.10;;;74;Челябинск;\n'
  + '1234567890;Ошибка в ИНН;49.41;;;;;\n';
document.getElementById('sample').href = URL.createObjectURL(new Blob(['﻿' + SAMPLE], { type: 'text/csv' }));

document.querySelectorAll('[data-src]').forEach((b) => b.addEventListener('click', () => {
  source = b.dataset.src;
  document.querySelectorAll('[data-src]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
}));
const form = document.getElementById('imp');
let fileText = null;
let fileName = null;
async function readFile(f) {
  if (!f) return;
  fileName = f.name;
  const buf = await f.arrayBuffer();
  let text = new TextDecoder('utf-8').decode(buf);
  if (text.includes('�')) text = new TextDecoder('windows-1251').decode(buf); // выгрузки из Excel
  fileText = text;
  form.csv.value = text.slice(0, 4000);
  toast(`Файл «${f.name}» прочитан`, 'ok');
}
document.getElementById('file').addEventListener('change', (e) => readFile(e.target.files[0]));
const drop = document.getElementById('drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); readFile(e.dataTransfer.files[0]); });

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const csv = fileText && form.csv.value === fileText.slice(0, 4000) ? fileText : form.csv.value;
  if (!csv.trim()) return toast('Выберите файл или вставьте CSV', 'bad');
  try {
    const r = await post('/api/onboarding/admin/import', { csv, source, filename: fileName });
    renderImport(r);
    fileText = null;
    loadList();
  } catch (err) { toast(err.message, 'bad'); }
});

function renderImport(r) {
  const box = document.getElementById('impResult');
  const linksCsv = 'ИНН;Наименование;Телефон;Email;Ссылка\n' + r.invites.map((i) => [i.inn, i.name, i.phone || '', i.email || '', location.origin + i.link].map((x) => `"${String(x).replace(/"/g, '""')}"`).join(';')).join('\n');
  box.innerHTML = `<div class="grid-4" style="margin-top:14px">
      <div class="stat"><small>Строк</small><b>${r.total}</b></div><div class="stat"><small>Приглашено</small><b>${r.created}</b></div>
      <div class="stat"><small>Уже в базе</small><b>${r.existing}</b></div><div class="stat"><small>Отбраковано</small><b>${r.rejected}</b></div></div>
    ${r.invites.length ? `<div class="notice warn" style="margin-top:12px">Ссылки показываются один раз (в базе хранится только хэш). Скачайте файл и отправьте приглашения.</div>
      <div class="btn-row" style="margin-top:8px"><a class="btn btn-primary btn-sm" download="invite-links-${r.batch_id}.csv" href="${URL.createObjectURL(new Blob(['﻿' + linksCsv], { type: 'text/csv' }))}">Скачать CSV со ссылками</a></div>
      <div class="table-wrap" style="margin-top:8px"><table class="tbl"><thead><tr><th>Стр.</th><th>Организация</th><th>Ссылка</th></tr></thead><tbody>
      ${r.invites.map((i) => `<tr><td>${i.line}</td><td><b>${esc(i.name)}</b><div class="small muted">${esc(i.inn)}${i.warnings.length ? ' · ' + esc(i.warnings.join(', ')) : ''}</div></td>
        <td class="link-cell"><button class="btn btn-ghost btn-sm" data-copy="${esc(location.origin + i.link)}">Копировать</button></td></tr>`).join('')}</tbody></table></div>` : ''}
    ${r.report.rejected.length ? `<details style="margin-top:10px"><summary>Отбраковка (${r.report.rejected.length})</summary><div class="table-wrap" style="margin-top:8px"><table class="tbl"><thead><tr><th>Стр.</th><th>ИНН</th><th>Причина</th></tr></thead><tbody>
      ${r.report.rejected.map((x) => `<tr><td>${x.line}</td><td class="mono">${esc(x.inn)}</td><td>${esc(x.reason)}</td></tr>`).join('')}</tbody></table></div></details>` : ''}`;
  box.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => { await navigator.clipboard?.writeText(b.dataset.copy); toast('Ссылка скопирована', 'ok'); }));
}

// ---------- список ----------
const tabsEl = document.getElementById('tabs');
tabsEl.innerHTML = TABS.map(([v, l]) => `<button type="button" data-tab="${v}" aria-pressed="${v === tab}">${l}</button>`).join('');
tabsEl.addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  tab = b.dataset.tab;
  tabsEl.querySelectorAll('[data-tab]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  loadList();
});
let qTimer;
document.getElementById('q').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(loadList, 250); });

async function loadList() {
  const q = document.getElementById('q').value.trim();
  const rows = document.getElementById('rows');
  try {
    const { profiles } = await get(`/api/onboarding/admin/profiles?status=${tab}${q ? '&q=' + encodeURIComponent(q) : ''}`);
    rows.innerHTML = profiles.length ? profiles.map((p) => `<tr class="click" data-id="${p.id}">
      <td><b>${esc(p.name)}</b><div class="small muted">${p.kind === 'carrier' ? 'перевозчик' : 'заказчик'} · ${esc(p.inn)}</div></td>
      <td>${esc(p.region_code || '—')}${p.city ? `<div class="small muted">${esc(p.city)}</div>` : ''}</td>
      <td>${chip(KYC[p.kyc_status] || KYC.pending)}</td>
      <td>${p.has_consent ? '<span class="chip ok">есть</span>' : '<span class="chip">нет</span>'}</td>
      <td>${p.kind === 'carrier' ? `${p.vehicles_with_sts}/${p.vehicles}` : '—'}</td>
      <td>${p.status === 'blocked' ? '<span class="chip bad">блок</span>' : ['imported', 'invited'].includes(p.status) ? '<span class="chip info">приглашён</span>' : chip(MOD[p.moderation_status] || MOD.pending)}${p.in_catalog ? ' <span class="chip ok">каталог</span>' : ''}</td></tr>`).join('')
      : '<tr><td colspan="6" class="muted">Нет профилей</td></tr>';
    rows.querySelectorAll('tr[data-id]').forEach((tr) => tr.addEventListener('click', () => openDetail(tr.dataset.id)));
  } catch (e) { rows.innerHTML = `<tr><td colspan="6">${esc(e.message)}</td></tr>`; }
}

// ---------- карточка ----------
async function openDetail(id) {
  current = id;
  const box = document.getElementById('detail');
  box.innerHTML = '<div class="muted">Загрузка…</div>';
  let p;
  try { p = await get(`/api/onboarding/admin/profiles/${id}`); } catch (e) { box.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; return; }
  const o = p.org;
  const k = p.kyc;
  const invited = ['imported', 'invited'].includes(o.status);
  box.innerHTML = `
    <div class="card-head"><div><p class="kicker">${o.kind === 'carrier' ? 'Перевозчик' : 'Заказчик'} · ${esc(o.source)}</p><h2>${esc(o.name)}</h2>
      <div class="btn-row">${chip(MOD[o.moderation_status] || MOD.pending)} ${chip(KYC[o.kyc_status] || KYC.pending)} ${p.in_catalog ? '<span class="chip ok">в каталоге</span>' : ''} ${o.status === 'blocked' ? '<span class="chip bad">заблокирован</span>' : ''}</div></div>
      <button class="btn btn-ghost btn-sm" data-act="recheck">Перепроверить ИНН</button></div>
    <div class="kyc-card"><dl class="kv">
      <dt>ИНН / ОГРН</dt><dd>${esc(o.inn)}${o.ogrn ? ' / ' + esc(o.ogrn) : ''}</dd>
      <dt>Регион</dt><dd>${esc(o.region_code || '—')}${o.city ? ', ' + esc(o.city) : ''}</dd>
      <dt>Контакт</dt><dd>${esc(o.contact_name || '—')} ${o.contact_phone ? '· ' + esc(o.contact_phone) : ''}</dd>
      ${k ? `<dt>Статус ЕГРЮЛ</dt><dd>${esc(COMPANY[k.company_status] || '—')} <span class="chip mono">${esc(k.provider)}</span></dd>
      <dt>НДС</dt><dd>${esc({ vat: 'с НДС', no_vat: 'без НДС' }[k.vat] || 'не определён')}</dd>
      <dt>Долги</dt><dd>${k.debts_kop === null ? 'нет данных' : rub((k.debts_kop || 0) + (k.penalties_kop || 0))}</dd>` : '<dt>KYC</dt><dd>не выполнялась</dd>'}
    </dl>${k ? [...(k.reasons || []), ...(k.warnings || [])].map((w) => `<div class="small">• ${esc(w)}</div>`).join('') : ''}</div>
    <h3 style="margin-top:16px">Чек-лист одобрения</h3>
    <ul class="checklist"><li class="${p.checklist.consent ? 'ok' : ''}">Действующее согласие 152-ФЗ</li><li class="${p.checklist.kyc ? 'ok' : ''}">Автопроверка ИНН не провалена</li>
      ${o.kind === 'carrier' ? `<li class="${p.checklist.vehicle_with_sts ? 'ok' : ''}">Машина с фото СТС</li>` : ''}</ul>
    ${o.kind === 'carrier' ? `<h3 style="margin-top:16px">Машины</h3>${p.vehicles.length ? p.vehicles.map((v) => `<div class="veh"><div>
      <b>${esc(BODY[v.body_type])} · ${String(v.length_m).replace('.', ',')} м · ${v.capacity_t} т</b><div class="spec">${esc(v.reg_number || '—')}${v.has_koniki ? ' · коники' : ''} · ${esc((v.regions || []).join(', '))} · ${esc(v.verification_status)}</div>
      ${v.has_sts ? `<details><summary class="small">Фото СТС</summary><a href="/api/onboarding/me/vehicles/${v.id}/sts" target="_blank" rel="noopener"><img class="sts-img" loading="lazy" alt="СТС" src="/api/onboarding/me/vehicles/${v.id}/sts" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'small muted',textContent:'PDF / открыть файл'}))" /></a></details>` : '<span class="chip bad">нет СТС</span>'}
      </div><div class="btn-row">${v.has_sts && v.verification_status !== 'verified' ? `<button class="btn btn-ok btn-sm" data-veh="${v.id}" data-st="verified">Подтвердить</button>` : ''}${v.verification_status !== 'rejected' ? `<button class="btn btn-ghost btn-sm" data-veh="${v.id}" data-st="rejected">Отклонить</button>` : ''}</div></div>`).join('') : '<div class="empty">Нет машин</div>'}` : ''}
    <h3 style="margin-top:16px">Согласия</h3>
    <div class="table-wrap"><table class="tbl"><thead><tr><th>Версия</th><th>Дано</th><th>Отозвано</th><th>IP (HMAC)</th></tr></thead><tbody>
      ${p.consents.length ? p.consents.map((c) => `<tr><td class="mono">${esc(c.text_version)}</td><td>${dt(c.given_at)}</td><td>${c.revoked_at ? dt(c.revoked_at) + (c.revoke_reason ? `<div class="small muted">${esc(c.revoke_reason)}</div>` : '') : '—'}</td><td class="hash">${esc(c.ip_hash)}</td></tr>`).join('') : '<tr><td colspan="4" class="muted">Согласия нет</td></tr>'}</tbody></table></div>
    <h3 style="margin-top:16px">Решение</h3>
    <label class="field"><span>Комментарий (обязателен при отказе и ручной проверке)</span><textarea id="note" rows="2" maxlength="500"></textarea></label>
    <div class="btn-row" style="margin-top:10px">
      ${invited ? '<button class="btn btn-ink" data-act="invite">Новая invite-ссылка</button>' : ''}
      ${!invited && o.status !== 'blocked' && o.moderation_status !== 'approved' ? '<button class="btn btn-ok" data-act="approve">Одобрить</button>' : ''}
      ${!invited && o.moderation_status !== 'rejected' && o.status !== 'blocked' ? '<button class="btn btn-ghost" data-act="reject">Отклонить</button>' : ''}
      ${o.status === 'blocked' ? '<button class="btn btn-ghost" data-act="unblock">Разблокировать</button>' : '<button class="btn btn-danger" data-act="block">Заблокировать</button>'}
    </div>
    <div id="inviteOut"></div>
    <details style="margin-top:16px"><summary class="small">Журнал (${p.log.length})</summary><ul class="small">${p.log.map((l) => `<li>${dt(l.at)} — ${esc(l.action)}${l.note ? ': ' + esc(l.note) : ''}</li>`).join('')}</ul></details>`;

  box.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => act(b.dataset.act)));
  box.querySelectorAll('[data-veh]').forEach((b) => b.addEventListener('click', async () => {
    const note = document.getElementById('note').value || undefined;
    try { await post(`/api/onboarding/admin/vehicles/${b.dataset.veh}/verify`, { status: b.dataset.st, note }); toast('Готово', 'ok'); openDetail(id); } catch (e) { toast(e.message, 'bad'); }
  }));
}

async function act(action) {
  const note = document.getElementById('note').value.trim() || undefined;
  try {
    if (action === 'recheck') { await post(`/api/onboarding/admin/profiles/${current}/recheck`); toast('Проверка обновлена', 'ok'); }
    else if (action === 'invite') {
      const r = await post(`/api/onboarding/admin/profiles/${current}/invite`);
      document.getElementById('inviteOut').innerHTML = `<div class="notice ok" style="margin-top:10px">Новая ссылка (предыдущие отозваны):<div class="link-cell">${esc(location.origin + r.link)}</div></div>`;
      return;
    } else {
      if (action === 'block' && !confirm('Заблокировать профиль? Пользователи потеряют доступ, профиль уйдёт из каталога.')) return;
      await post(`/api/onboarding/admin/profiles/${current}/moderate`, { action, note });
      toast({ approve: 'Профиль одобрен', reject: 'Профиль отклонён', block: 'Заблокирован', unblock: 'Разблокирован' }[action], 'ok');
    }
    openDetail(current);
    loadList();
  } catch (e) { toast(e.message, 'bad'); }
}

loadList();
