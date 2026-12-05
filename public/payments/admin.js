// Консоль арбитра: банк и SLA, рубильник fallback, споры, ручное закрытие, журнал платежей, аудит, сверка.
import { call, esc, rub, pct, dt, hm, chip, breakdown, splitBar, toast, TARIFF, DECISION } from './common.js';

const $ = (s) => document.querySelector(s);
const state = { meta: null, bank: null, disputes: [], payments: [], filter: '', open: null };

const ACTIONS = {
  payment_registered: 'Платёж зарегистрирован', reserved: 'Резерв на номинальном счёте', reserve_failed: 'Резерв не прошёл',
  carrier_set: 'Реквизиты перевозчика', carrier_rejected: 'Реквизиты отклонены', demurrage_accrued: 'Начислен простой',
  demurrage_ignored: 'Простой после фиксации расчёта', penalty_added: 'Штраф', unloaded: 'Выгрузка подтверждена',
  accepted: 'Приёмка заказчиком', auto_accepted: 'Автоакцепт', authorized: 'PaymentAuthorized (DLT)',
  authorized_duplicate: 'Повтор авторизации DLT', authorization_mismatch: 'Сумма DLT не совпала', settled: 'Расщепление выполнено',
  settle_failed: 'Сбой расщепления', settle_blocked: 'Расщепление заблокировано', dispute_opened: 'Открыт спор',
  dispute_resolved: 'Решение по спору', dispute_resolved_after_payout: 'Решение после выплаты', cancelled: 'Отмена, возврат резерва',
  fallback_on: 'Fallback ВКЛЮЧЁН', fallback_off: 'Fallback выключен', manual_close: 'Ручное закрытие', reconcile: 'Сверка',
  bank_status: 'Статус банка', bank_alert_warning: 'Алерт: сбой 15 мин', bank_alert_major: 'Алерт: сбой 1 ч', bank_alert_critical: 'Алерт: сбой > SLA',
  mock_outage_on: 'Демо: сбой банка', mock_outage_off: 'Демо: банк восстановлен', order_transition_failed: 'Статус рейса не сменён',
};

const ROLE = { customer: 'заказчик', carrier: 'перевозчик', admin: 'арбитр', system: 'система', observer: 'наблюдатель' };
const label = (p) => (p.order ? `${esc(p.order.number)} · ${esc(p.order.from)} → ${esc(p.order.to)}` : `<span class="mono">${esc(String(p.orderId).slice(0, 8))}</span>`);

async function load() {
  try {
    const [meta, bank, disputes, payments] = await Promise.all([
      call('GET', '/api/payments/meta'),
      call('GET', '/api/payments/bank'),
      call('GET', '/api/payments/disputes?status=open'),
      call('GET', `/api/payments${state.filter ? `?status=${state.filter}` : ''}`),
    ]);
    Object.assign(state, { meta, bank, disputes: disputes.items, payments: payments.items });
    render();
    loadAudit();
  } catch (e) {
    if (e.status === 403 || e.status === 401) $('#denied').classList.remove('hidden');
    else toast(e.message, 'bad');
  }
}

async function loadAudit() {
  const [a, v] = await Promise.all([call('GET', '/api/payments/audit?limit=80'), call('GET', '/api/payments/audit/verify')]);
  $('#chain').textContent = v.ok ? `цепочка цела · ${v.checked}` : `разрыв на #${v.brokenAt}`;
  $('#chain').className = `chip mono ${v.ok ? 'ok' : 'bad'}`;
  $('#audit').innerHTML = a.items.length
    ? a.items.map((r) => `<div><time>${dt(r.at)}</time><span><b>${esc(ACTIONS[r.action] || r.action)}</b>${r.orderId ? ` · ${esc(String(r.orderId).slice(0, 8))}` : ''} · ${esc(ROLE[r.actorRole] || r.actorRole || '')}${r.details?.reason ? ` · «${esc(r.details.reason)}»` : ''}${r.details?.code ? ` · ${esc(r.details.code)}` : ''}<br><span class="h">${esc(r.hash.slice(0, 24))}…</span></span></div>`).join('')
    : '<div><span class="muted">Записей пока нет</span></div>';
}

function render() {
  const { bank, meta } = state;
  const h = bank.health;
  const fb = bank.fallback;
  $('#bankLamp').className = `pm-lamp ${h.status}`;
  $('#bankLamp').textContent = `Банк: ${h.statusLabel}`;
  $('#bankMode').textContent = bank.bank.mode === 'mock' ? 'мок банка' : esc(bank.bank.title);
  const active = state.payments.filter((p) => ['reserved', 'awaiting_acceptance', 'accepted'].includes(p.status));
  const held = state.payments.filter((p) => !['settled', 'settled_manual', 'cancelled', 'new', 'failed'].includes(p.status)).reduce((a, p) => a + (p.heldKop || 0), 0);
  $('#stats').innerHTML = `
    <div class="stat"><small>API банка</small><b>${esc(h.statusLabel)}</b><span>${h.status === 'down' ? `сбой ${hm(h.outageMinutes)}` : h.lastOkAt ? `ответ ${dt(h.lastOkAt)}` : 'проверок ещё не было'}</span></div>
    <div class="stat"><small>SLA до fallback</small><b>${h.status === 'down' ? (h.slaBreached ? 'превышен' : hm(h.slaRemainingMinutes)) : hm(h.slaMinutes)}</b><span>порог ${meta.fallbackOutageHours} ч</span></div>
    <div class="stat"><small>Fallback</small><b style="color:${fb.active ? 'var(--bad)' : 'inherit'}">${fb.active ? 'ВКЛЮЧЁН · 0%' : 'выключен'}</b><span>${fb.active ? `с ${dt(fb.activatedAt)}` : 'комиссия по тарифу'}</span></div>
    <div class="stat"><small>На номинальном счёте</small><b>${rub(held)}</b><span>${active.length} рейсов в работе · ${state.disputes.length} в споре</span></div>`;
  renderBank();
  renderDisputes();
  renderManual();
  renderLedger();
}

function renderBank() {
  const { bank, meta } = state;
  const h = bank.health;
  const fb = bank.fallback;
  const share = h.status === 'down' ? Math.min(100, (h.outageMinutes / h.slaMinutes) * 100) : 0;
  const demo = meta.demo && bank.bank.mode === 'mock';
  $('#bankBody').innerHTML = `
    <dl class="pm-kv">
      <dt>Статус</dt><dd><span class="pm-lamp ${h.status}">${esc(h.statusLabel)}</span></dd>
      <dt>Сбой с</dt><dd>${h.downSince ? dt(h.downSince) : '—'}</dd>
      <dt>Последняя ошибка</dt><dd>${h.lastError ? `<span class="mono">${esc(h.lastError.code)}</span> ${esc(h.lastError.message)}` : '—'}</dd>
      <dt>Алерты</dt><dd>${h.alertsSent?.length ? h.alertsSent.map((a) => `<span class="chip ${a === 'critical' ? 'bad' : 'warn'}">${a}</span>`).join(' ') : '—'}</dd>
    </dl>
    <div class="pm-sla" aria-label="SLA-таймер сбоя">
      <div class="pm-sla-track"><div class="pm-sla-fill" style="width:${share}%"></div></div>
      <div class="pm-sla-marks"><span>0</span><span>${hm(h.status === 'down' ? h.outageMinutes : 0)} из ${meta.fallbackOutageHours} ч</span><span>fallback</span></div>
    </div>
    ${demo ? `<div class="btn-row" style="margin:14px 0">
      <span class="small muted">Демо:</span>
      ${bank.bank.outage ? `<button class="btn btn-ghost btn-sm" data-outage="250">Сбой длится 4 ч 10 мин</button><button class="btn btn-ok btn-sm" data-outage="off">Восстановить банк</button>` : '<button class="btn btn-ghost btn-sm" data-outage="0">Имитировать сбой API</button>'}
    </div>` : ''}
    <div class="pm-switch ${fb.active ? 'on' : ''}" style="margin-top:14px">
      <div>
        <h3>Ручной fallback-рубильник</h3>
        <p class="small muted" style="margin:0">${fb.active ? `Включил ${esc(fb.activatedByName || 'арбитр')} ${dt(fb.activatedAt)}: «${esc(fb.reason)}». Комиссия платформы 0%.` : h.slaBreached ? 'Сбой API дольше порога — можно включить ручной режим.' : `Доступен при сбое API банка дольше ${meta.fallbackOutageHours} ч.`}</p>
      </div>
      ${fb.active ? '<button class="btn btn-ghost" data-fb="off">Выключить</button>' : `<button class="btn btn-danger" data-fb="on" ${h.slaBreached ? '' : 'disabled'}>Включить fallback</button>`}
    </div>
    ${!fb.active && h.slaBreached ? '<label class="field" style="margin-top:10px"><span>Причина включения (в журнал)</span><textarea id="fbReason" placeholder="Например: API номинального счёта недоступно с 09:10, банк подтвердил инцидент"></textarea></label>' : ''}`;
}

function disputeCard(d) {
  const p = d.payment;
  const s = p?.preview;
  return `<article class="pm-dispute" data-order="${esc(d.orderId)}">
    <div class="pm-dispute-head"><b>${d.order ? `${esc(d.order.number)} · ${esc(d.order.from)} → ${esc(d.order.to)}` : esc(d.orderId)}</b><span class="small muted">открыт ${dt(d.openedAt)} · ${esc(ROLE[d.openedRole] || d.openedRole || '')}</span></div>
    <div class="pm-quote">${esc(d.reason)}</div>
    ${p ? `<p class="small" style="margin:0">Итог рейса <b class="mono">${rub(s?.totalKop)}</b> · заморожено <b class="mono">${rub(p.heldKop)}</b> · тариф ${esc(TARIFF[p.tariff] || p.tariff)} ${pct(p.tariffBp)}</p>` : ''}
    <div class="pm-decide">
      <label class="field"><span>Сумма перевозчику (для частичного), ₽</span><input type="number" min="0" step="0.01" inputmode="decimal" data-amount placeholder="${s ? (s.totalKop / 200).toFixed(0) : ''}"></label>
      <label class="field"><span>Комментарий арбитра</span><input type="text" data-comment placeholder="Основание решения"></label>
    </div>
    <div class="btn-row" style="margin-top:10px">
      <button class="btn btn-ink btn-sm" data-decide="carrier">В пользу перевозчика</button>
      <button class="btn btn-ghost btn-sm" data-decide="customer">В пользу заказчика</button>
      <button class="btn btn-primary btn-sm" data-decide="partial">Частично</button>
    </div>
  </article>`;
}

function renderDisputes() {
  $('#dispCount').textContent = state.disputes.length;
  $('#disputes').innerHTML = state.disputes.length ? state.disputes.map(disputeCard).join('') : '<div class="empty">Открытых споров нет</div>';
}

function renderManual() {
  const fb = state.bank.fallback;
  const list = state.payments.filter((p) => ['reserved', 'awaiting_acceptance', 'accepted'].includes(p.status));
  $('#manualHint').className = `chip ${fb.active ? 'bad' : ''}`;
  $('#manualHint').textContent = fb.active ? 'fallback включён · комиссия 0%' : 'только при включённом fallback';
  if (!fb.active) {
    $('#manual').innerHTML = '<p class="muted" style="margin:0">При сбое API банка дольше порога арбитр включает рубильник и закрывает рейсы вручную: выплата идёт платёжным поручением из банк-клиента, комиссия платформы — 0%, в журнал пишется кто, когда и почему.</p>';
    return;
  }
  $('#manual').innerHTML = list.length
    ? `<div class="table-wrap"><table class="tbl" style="width:100%"><thead><tr><th>Рейс</th><th>Статус</th><th class="num">Перевозчику</th><th>Причина</th><th></th></tr></thead><tbody>
      ${list.map((p) => `<tr data-order="${esc(p.orderId)}"><td>${label(p)}</td><td>${chip(p)}</td><td class="num">${rub(p.preview ? p.preview.carrierKop : null)}</td>
        <td><input class="inp" style="width:100%;min-width:180px" data-reason placeholder="Почему закрываем вручную"></td>
        <td><button class="btn btn-danger btn-sm" data-close>Закрыть вручную</button></td></tr>`).join('')}
      </tbody></table></div>`
    : '<div class="empty">Нет рейсов, ожидающих расщепления</div>';
}

function renderLedger() {
  $('#ledger').innerHTML = state.payments.length
    ? state.payments.map((p) => {
      const s = p.settlement && !p.settlement.planned ? p.settlement : p.preview;
      const row = `<tr class="click" data-row="${esc(p.orderId)}"><td>${label(p)}</td><td>${chip(p)}${p.lastError ? ` <span class="chip bad mono" title="${esc(p.lastError.message)}">${esc(p.lastError.code)}</span>` : ''}</td>
        <td class="num">${rub(p.freightKop)}</td><td class="num pm-hide-sm">${rub(s?.totalKop)}</td><td class="num pm-hide-sm">${s ? `${rub(s.commissionKop)} <span class="muted">${pct(s.commissionBp)}</span>` : '—'}</td>
        <td class="num pm-hide-sm">${rub(p.heldKop)}</td><td class="pm-hide-sm small">${dt(p.updatedAt)}</td></tr>`;
      return row + (state.open === p.orderId ? `<tr class="pm-detail"><td colspan="7" id="detail">Загрузка…</td></tr>` : '');
    }).join('')
    : '<tr><td colspan="7"><div class="empty">Платежей пока нет</div></td></tr>';
  if (state.open) loadDetail(state.open);
}

async function loadDetail(orderId) {
  const p = await call('GET', `/api/payments/orders/${encodeURIComponent(orderId)}`);
  const el = document.getElementById('detail');
  if (!el) return;
  const demo = state.meta.demo;
  el.innerHTML = `<div class="grid-2">
    <div>${breakdown(p)}${splitBar(p)}</div>
    <div>
      <dl class="pm-kv">
        <dt>Сделка в банке</dt><dd class="mono">${esc(p.dealId || '—')}</dd>
        <dt>Тариф</dt><dd>${esc(TARIFF[p.tariff] || p.tariff)} · ${pct(p.tariffBp)} (${esc(p.tariffSource)})</dd>
        <dt>Перевозчик</dt><dd>${p.carrier ? `${esc(p.carrier.legalForm === 'IP' ? 'ИП' : 'ООО')} ${esc(p.carrier.name || '')} · р/с ${esc(p.carrier.account)}` : '—'}</dd>
        <dt>Выгрузка</dt><dd>${dt(p.unloadedAt)}${p.autoAcceptAt ? ` · автоакцепт ${dt(p.autoAcceptAt)}` : ''}</dd>
        <dt>DLT</dt><dd>${p.authorizedAt ? `авторизовано ${dt(p.authorizedAt)}` : p.authMismatch ? `<span class="chip bad">сумма не совпала: ${rub(p.authMismatch.dltAmountKop)}</span>` : state.meta.requireDltAuth ? 'ждём PaymentAuthorized' : 'не требуется'}</dd>
        ${p.arbiterDecision ? `<dt>Арбитр</dt><dd>${esc(DECISION[p.arbiterDecision.decision])}</dd>` : ''}
      </dl>
      <table class="pm-legs"><thead><tr><th>Нога</th><th class="num">Сумма</th><th>Статус</th><th>Ключ идемпотентности</th></tr></thead><tbody>
        ${(p.legs || []).map((l) => `<tr><td>${esc({ reserve: 'Резерв', topup: 'Доначисление', carrier: 'Перевозчику', platform: 'Платформе', refund: 'Возврат' }[l.kind])}</td><td class="num">${rub(l.amountKop)}</td><td>${esc({ done: 'проведено', manual: 'вручную', pending: 'ожидает', failed: 'ошибка' }[l.status])}</td><td class="mono small">${esc(l.idempotencyKey)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Движений нет</td></tr>'}
      </tbody></table>
      <div class="btn-row" style="margin-top:10px">
        ${p.status === 'awaiting_acceptance' ? '<button class="btn btn-ghost btn-sm" data-act="accept">Принять за заказчика</button>' : ''}
        ${demo && ['awaiting_acceptance', 'accepted'].includes(p.status) && !p.authorizedAt ? '<button class="btn btn-ghost btn-sm" data-act="authorize">Демо: PaymentAuthorized</button>' : ''}
        ${['reserved', 'awaiting_acceptance', 'accepted'].includes(p.status) ? `<select class="inp" data-pen style="max-width:240px">${state.meta.penaltyRules.map((r) => `<option value="${r.code}">${esc(r.title)}</option>`).join('')}</select><input class="inp" data-pen-val style="width:110px" placeholder="часы / ₽"><button class="btn btn-ghost btn-sm" data-act="penalty">Штраф</button>` : ''}
      </div>
    </div>
  </div>`;
}

// ---------- действия ----------
async function act(fn, ok) {
  try {
    const r = await fn();
    if (ok) toast(typeof ok === 'function' ? ok(r) : ok, 'ok');
    await load();
    return r;
  } catch (e) {
    toast(e.message, 'bad');
    return null;
  }
}

document.addEventListener('click', async (ev) => {
  const t = ev.target.closest('button, tr[data-row]');
  if (!t) return;
  if (t.id === 'btnTick') return act(() => call('POST', '/api/payments/tick', {}), (r) => `Проверка выполнена: автоакцепт ${r.autoAccepted?.length || 0}, расщеплено ${r.settled?.length || 0}`);
  if (t.id === 'btnRecon') return reconcile();
  if (t.dataset.outage) {
    const v = t.dataset.outage;
    return act(() => call('POST', '/api/payments/mock/outage', v === 'off' ? { down: false } : { down: true, backdateMinutes: Number(v) }), v === 'off' ? 'Банк снова отвечает' : 'Сбой API банка имитирован');
  }
  if (t.dataset.fb) {
    if (t.dataset.fb === 'on') {
      const reason = $('#fbReason')?.value || '';
      return act(() => call('POST', '/api/payments/fallback', { active: true, reason }), 'Fallback включён: комиссия платформы 0%');
    }
    return act(() => call('POST', '/api/payments/fallback', { active: false, reason: 'Банк восстановлен' }), 'Fallback выключен');
  }
  if (t.dataset.decide) {
    const card = t.closest('[data-order]');
    const decision = t.dataset.decide;
    const body = { decision, comment: card.querySelector('[data-comment]').value };
    if (decision === 'partial') body.carrierAmountRub = card.querySelector('[data-amount]').value;
    if (!confirm(`Вынести решение ${DECISION[decision]}? Деньги будут расщеплены сразу.`)) return;
    return act(() => call('POST', `/api/payments/orders/${encodeURIComponent(card.dataset.order)}/resolve`, body), (r) => (r.warning ? r.warning : r.settle?.settled ? 'Решение вынесено, деньги расщеплены' : `Решение вынесено; расщепление: ${r.settle?.error?.message || r.settle?.reason || 'ожидает'}`));
  }
  if (t.dataset.close !== undefined) {
    const tr = t.closest('tr');
    const reason = tr.querySelector('[data-reason]').value;
    return act(() => call('POST', `/api/payments/orders/${encodeURIComponent(tr.dataset.order)}/manual-close`, { reason }), 'Рейс закрыт вручную, комиссия 0%');
  }
  if (t.dataset.act) {
    const id = state.open;
    if (t.dataset.act === 'accept') return act(() => call('POST', `/api/payments/orders/${encodeURIComponent(id)}/accept`, {}), 'Рейс принят');
    if (t.dataset.act === 'authorize') return act(() => call('POST', `/api/payments/orders/${encodeURIComponent(id)}/mock-authorize`, {}), 'Сигнал PaymentAuthorized отправлен');
    if (t.dataset.act === 'penalty') {
      const code = document.querySelector('[data-pen]').value;
      const v = document.querySelector('[data-pen-val]').value;
      const rule = state.meta.penaltyRules.find((r) => r.code === code);
      const body = { ruleCode: code, ...(rule.kind === 'per_hour' ? { hours: Number(v) } : rule.kind === 'manual' ? { amountRub: v } : {}) };
      return act(() => call('POST', `/api/payments/orders/${encodeURIComponent(id)}/penalties`, body), (r) => `Штраф ${rub(r.penalty.amountKop)} добавлен`);
    }
  }
  if (t.dataset.row) {
    state.open = state.open === t.dataset.row ? null : t.dataset.row;
    renderLedger();
  }
});

$('#filter').addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-f]');
  if (!b) return;
  for (const x of $('#filter').querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
  state.filter = b.dataset.f;
  load();
});

async function reconcile() {
  try {
    const r = await call('POST', '/api/payments/reconcile', {});
    const issues = r.issues.filter((i) => i.severity !== 'info');
    const info = r.issues.filter((i) => i.severity === 'info').length;
    $('#recon').innerHTML = `<div class="notice ${r.ok ? 'ok' : 'bad'}">${r.ok ? 'Расхождений нет' : `Ошибок: ${r.errors}`} · ног в ледгере ${r.ledgerLegs}, операций в выписке ${r.bankOperations}${info ? ` · ручных выплат к сверке: ${info}` : ''} · ${dt(r.at)}</div>
      ${issues.length ? `<ul class="pm-issues">${issues.map((i) => `<li class="${i.severity}"><b>${esc(i.type)}</b> ${esc(i.message)}${i.orderId ? ` · ${esc(String(i.orderId).slice(0, 8))}` : ''}</li>`).join('')}</ul>` : ''}`;
    loadAudit();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

load();
setInterval(() => { if (!document.hidden && !document.activeElement?.matches('input, textarea, select')) load(); }, 15000);
