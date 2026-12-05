// Панель модуля payments в карточке рейса кабинета ядра: mount(el, { order, user, api, refresh }).
import { renderPanel } from './panel.js';

export async function mount(el, { order, user, refresh }) {
  if (!document.querySelector('link[href="/payments/payments.css"]')) {
    const l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = '/payments/payments.css';
    document.head.append(l);
  }
  if (user?.role === 'observer') { el.innerHTML = ''; return; }
  el.innerHTML = '<div class="card" style="margin-top:12px"><p class="muted">Оплата: загрузка…</p></div>';
  await renderPanel(el.firstElementChild, order.id, user, { onChange: refresh });
}
