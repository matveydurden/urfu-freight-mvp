// Панель платежа рейса (кабинет заказчика и карточка рейса): резерв, итог, приёмка, спор.
import { call, esc, rub, pct, dt, chip, breakdown, splitBar, steps, toast, TARIFF, DECISION } from './common.js';

export async function renderPanel(el, orderId, user, { onChange, title = true } = {}) {
  let p;
  try {
    p = await call('GET', `/api/payments/orders/${encodeURIComponent(orderId)}`);
  } catch (e) {
    el.innerHTML = `<p class="muted">Платёж недоступен: ${esc(e.message)}</p>`;
    return;
  }
  const role = user?.role;
  const canPay = role === 'customer' || role === 'admin';
  const openDispute = (p.disputes || []).find((d) => d.status === 'open');
  const lastResolved = (p.disputes || []).find((d) => d.status === 'resolved');

  let body;
  if (!p.exists || ['new', 'failed'].includes(p.status)) {
    const q = p.quote || (p.preview ? { freightKop: p.preview.freightKop, commissionKop: p.preview.commissionKop, holdKop: p.preview.freightKop + p.preview.commissionKop, commissionBp: p.preview.commissionBp } : null);
    body = `
      ${p.status === 'failed' ? `<div class="notice bad" style="margin-bottom:12px">Резерв не прошёл: ${esc(p.lastError?.message || 'банк отклонил операцию')}. Пополните счёт и повторите.</div>` : ''}
      <p style="margin:0 0 10px">До выезда водителя на номинальном счёте удерживается <b>100% фрахта</b> и комиссия платформы по тарифу. Деньги не уходят перевозчику, пока рейс не выгружен и не принят.</p>
      ${q ? `<div class="pm-receipt">
        <div class="pm-row"><span>Фрахт</span><b class="mono">${rub(q.freightKop)}</b></div>
        <div class="pm-row"><span>Комиссия платформы · ${pct(q.commissionBp)}</span><b class="mono">${rub(q.commissionKop)}</b></div>
        <div class="pm-row pm-total"><span>К резерву</span><b class="mono">${rub(q.holdKop)}</b></div>
      </div>` : ''}
      ${canPay ? `<div class="pm-actions"><button class="btn btn-primary btn-lg" data-pay="reserve">Зарезервировать ${q ? rub(q.holdKop) : ''}</button></div>` : ''}`;
  } else {
    const auto = p.status === 'awaiting_acceptance' && p.autoAcceptAt
      ? `<div class="notice warn" style="margin:12px 0 0">Рейс выгружен ${dt(p.unloadedAt)}. Если не принять и не открыть спор — автоакцепт <b>${dt(p.autoAcceptAt)}</b>.</div>` : '';
    const disputeBox = openDispute
      ? `<div class="notice bad" style="margin:12px 0 0"><b>Спор открыт ${dt(openDispute.openedAt)}.</b> Деньги заморожены до решения арбитра.<br>«${esc(openDispute.reason)}»</div>` : '';
    const resolvedBox = lastResolved && !openDispute
      ? `<div class="notice" style="margin:12px 0 0">Решение арбитра: ${esc(DECISION[lastResolved.decision] || lastResolved.decision)}${lastResolved.comment ? ` — «${esc(lastResolved.comment)}»` : ''}</div>` : '';
    const waiting = p.status === 'accepted' && !p.lastError ? '<p class="small muted" style="margin:10px 0 0">Рейс принят. Ожидаем подтверждение смарт-контракта DLT и расщепление на номинальном счёте.</p>' : '';
    const err = p.lastError && ['accepted', 'reserved'].includes(p.status) ? `<div class="notice warn" style="margin:12px 0 0">Банк: ${esc(p.lastError.message)}. Повтор — автоматически.</div>` : '';
    const acts = [];
    if (canPay && p.status === 'awaiting_acceptance') acts.push('<button class="btn btn-ok" data-pay="accept">Принять рейс и оплатить</button>');
    if (role === 'customer' && p.status === 'reserved') acts.push('<button class="btn btn-ghost" data-pay="cancel">Отменить и вернуть резерв</button>');
    const canDispute = ['customer', 'carrier'].includes(role) && ['reserved', 'awaiting_acceptance', 'accepted'].includes(p.status);
    body = `
      ${steps(p)}
      ${breakdown(p)}
      ${splitBar(p)}
      ${auto}${disputeBox}${resolvedBox}${waiting}${err}
      ${acts.length || canDispute ? `<div class="pm-actions">
        ${acts.length ? `<div class="btn-row">${acts.join('')}</div>` : ''}
        ${canDispute ? `<details><summary class="small" style="cursor:pointer">Открыть спор</summary>
          <label class="field" style="margin-top:8px"><span>Что не так (видит арбитр)</span><textarea data-reason placeholder="Например: недовес 1,2 т по акту весовой, повреждение пломбы"></textarea></label>
          <button class="btn btn-danger btn-sm" style="margin-top:8px" data-pay="dispute">Открыть спор и заморозить оплату</button>
        </details>` : ''}
      </div>` : ''}`;
  }

  el.innerHTML = `${title ? `<div class="card-head"><h3>Оплата через номинальный счёт</h3>${chip(p)}</div>` : ''}
    ${body}
    <p class="small muted" style="margin:10px 0 0">Тариф ${esc(TARIFF[p.tariff] || p.tariff || '')}${p.dealId ? ` · сделка <span class="mono">${esc(p.dealId)}</span>` : ''}${p.carrier ? ` · выплата на р/с ${esc(p.carrier.legalForm === 'IP' ? 'ИП' : 'ООО')} ${esc(p.carrier.account)}` : ''}</p>`;

  el.onclick = async (ev) => {
    const b = ev.target.closest('[data-pay]');
    if (!b) return;
    const a = b.dataset.pay;
    const path = `/api/payments/orders/${encodeURIComponent(orderId)}/${a}`;
    let body2 = {};
    if (a === 'dispute') {
      body2 = { reason: el.querySelector('[data-reason]')?.value || '' };
    }
    if (a === 'cancel' && !confirm('Отменить рейс и вернуть резерв на счёт?')) return;
    b.disabled = true;
    try {
      const r = await call('POST', path, body2, { key: b.dataset.key || (b.dataset.key = crypto.randomUUID?.() || String(Date.now())) });
      toast({ reserve: 'Деньги зарезервированы на номинальном счёте', accept: r.settle?.settled ? 'Рейс принят, деньги расщеплены' : 'Рейс принят', cancel: 'Резерв возвращён', dispute: 'Спор открыт, оплата заморожена' }[a], 'ok');
      onChange ? await onChange() : await renderPanel(el, orderId, user, { onChange, title });
    } catch (e) {
      toast(e.message, 'bad');
      b.disabled = false;
    }
  };
}
