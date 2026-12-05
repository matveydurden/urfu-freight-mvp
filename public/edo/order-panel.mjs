// Панель ЭДО в карточке рейса кабинета ядра (/app/#/orders/<id>).
import { renderEdo } from './edo-ui.mjs';

let cssLoaded = false;
function ensureCss() {
  if (cssLoaded || document.querySelector('link[href="/edo/edo.css"]')) return;
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  l.href = '/edo/edo.css';
  document.head.append(l);
  cssLoaded = true;
}

export async function mount(el, { order, api }) {
  ensureCss();
  const call = (method, path, body) => api(method, path, body);
  await renderEdo(el, { orderId: order.id, api: call });
}
