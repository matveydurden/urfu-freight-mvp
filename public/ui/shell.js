// Общая шапка для всех страниц (кабинет и модули): <header data-rk-shell></header> + этот скрипт.
// Атрибут data-public — страница доступна без входа (регистрация, invite), иначе без сессии — переход на вход.
import { NAV, ROLE_LABELS } from './nav.js';
import { me, post, esc } from './api.js';

const MARK = '<svg viewBox="0 0 32 32" aria-hidden="true"><rect x="3" y="9" width="9" height="9" rx="2"/><rect x="20" y="9" width="9" height="9" rx="2"/><path d="M12 13.5h8"/><circle cx="8" cy="25" r="2.6"/><circle cx="24" cy="25" r="2.6"/></svg>';

export function isCurrent(item) {
  const here = location.pathname + location.hash;
  if (item.match) return location.pathname.startsWith('/app') && location.hash.startsWith(item.match);
  const p = item.href.replace(/index\.html$/, '');
  return location.pathname === item.href || (p.endsWith('/') && location.pathname.startsWith(p) && p !== '/') || here === item.href;
}

export async function renderShell(el, { user, extra = '' } = {}) {
  const items = user ? NAV[user.role] || [] : [];
  el.className = 'rk-top';
  el.innerHTML = `<div class="rk-top-in">
    <a class="rk-brand" href="/" title="РейсКонтроль — на главную (режим «Показ»)"><span class="rk-mark">${MARK}</span><span><b>РейсКонтроль</b><small>MVP v1 · УрФО</small></span></a>
    <nav class="rk-nav" aria-label="Разделы">${items.map((i) => `<a href="${i.href}" ${isCurrent(i) ? 'aria-current="page"' : ''}>${esc(i.label)}</a>`).join('')}${extra}</nav>
    <div class="rk-user">${user ? `
      <div class="rk-user-chip" title="${esc(user.fullName)}"><span class="rk-ava ${user.role}">${esc((user.fullName || '?').trim()[0])}</span><span><b>${esc(user.fullName)}</b><small>${esc(ROLE_LABELS[user.role] || user.role)}${user.orgName ? ' · ' + esc(user.orgName) : ''}</small></span></div>
      <button class="btn btn-ghost btn-sm" data-logout>Выйти</button>` : `<a class="btn btn-ink btn-sm" href="/app/#/login">Войти</a>`}
    </div></div>`;
  el.querySelector('[data-logout]')?.addEventListener('click', async () => { await post('/api/auth/logout').catch(() => {}); location.href = '/app/#/login'; });
  return el;
}

const host = document.querySelector('header[data-rk-shell]');
if (host) {
  me().then((user) => {
    if (!user && !host.hasAttribute('data-public')) { location.href = `/app/#/login?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`; return; }
    renderShell(host, { user });
    window.dispatchEvent(new CustomEvent('rk:user', { detail: user }));
  });
}
