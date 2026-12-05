// Кабинет заказчика / перевозчика: свои платежи, резерв и итог по каждому рейсу.
import { call, esc, rub } from './common.js';
import { renderPanel } from './panel.js';

const $ = (s) => document.querySelector(s);
let user = null;

async function load() {
  let items;
  try {
    ({ items } = await call('GET', '/api/payments'));
  } catch (e) {
    $('#list').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
    return;
  }
  const sum = (f) => items.filter(f).reduce((a, p) => a + (p.heldKop || 0), 0);
  const held = sum((p) => ['reserved', 'awaiting_acceptance', 'accepted', 'disputed', 'settling'].includes(p.status));
  const paid = items.filter((p) => ['settled', 'settled_manual'].includes(p.status));
  const commission = paid.reduce((a, p) => a + (p.settlement?.commissionKop || 0), 0);
  const carrierPaid = paid.reduce((a, p) => a + (p.settlement?.carrierKop || 0), 0);
  $('#totals').innerHTML = `
    <div class="stat"><small>Сейчас в резерве</small><b>${rub(held)}</b><span>на номинальном счёте</span></div>
    <div class="stat"><small>${user?.role === 'carrier' ? 'Получено на р/с' : 'Оплачено перевозчикам'}</small><b>${rub(carrierPaid)}</b><span>${paid.length} рейсов</span></div>
    <div class="stat"><small>Комиссия платформы</small><b>${rub(commission)}</b><span>${user?.role === 'carrier' ? 'платит заказчик, водителю 0 ₽' : 'по тарифу'}</span></div>
    <div class="stat"><small>Споры</small><b>${items.filter((p) => p.status === 'disputed').length}</b><span>оплата заморожена</span></div>`;
  if (!items.length) {
    $('#list').innerHTML = '<div class="empty">Платежей пока нет. Резерв создаётся из карточки рейса: <a href="/app/#/orders">Рейсы</a></div>';
    return;
  }
  $('#list').innerHTML = items.map((p) => `<article class="card" data-order="${esc(p.orderId)}">
      <p class="kicker" style="margin-bottom:6px">${p.order ? `${esc(p.order.number)} · ${esc(p.order.from)} → ${esc(p.order.to)}` : 'Рейс'} ${p.order ? `· <a href="/app/#/orders/${esc(p.order.id)}">карточка</a>` : ''}</p>
      <div data-panel><p class="muted">Загрузка…</p></div>
    </article>`).join('');
  for (const card of document.querySelectorAll('[data-order]')) {
    renderPanel(card.querySelector('[data-panel]'), card.dataset.order, user, { onChange: load });
  }
}

window.addEventListener('rk:user', (e) => {
  user = e.detail;
  if (user?.role === 'admin') $('#toAdmin').classList.remove('hidden');
  load();
});
