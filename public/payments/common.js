// Общие помощники страниц модуля payments: запросы с Idempotency-Key, форматирование, разбор суммы, полоса расщепления.
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const rub = (kop) => (kop === null || kop === undefined ? '—' : `${(Math.round(Number(kop)) / 100).toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} ₽`);
export const pct = (bp) => `${(Number(bp) / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 })}%`;
const TZ = 'Asia/Yekaterinburg';
export const dt = (iso) => (iso ? new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: TZ }) : '—');
export const hm = (min) => { const m = Math.max(0, Math.round(Number(min) || 0)); return m >= 60 ? `${Math.floor(m / 60)} ч ${String(m % 60).padStart(2, '0')} мин` : `${m} мин`; };
export const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

/** Запрос к API. Для изменяющих запросов — Idempotency-Key (повтор клика/сети не спишет дважды). */
export async function call(method, path, body, { key } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['Idempotency-Key'] = key || uuid();
  const res = await fetch(path, { method, credentials: 'same-origin', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Ошибка ${res.status}`), { status: res.status, code: data.code, data });
  return data;
}

export const STATUS_CHIP = {
  new: '', reserving: 'info', reserved: 'info', awaiting_acceptance: 'warn', accepted: 'signal', settling: 'signal',
  settled: 'ok', settled_manual: 'ok', disputed: 'bad', cancelled: '', failed: 'bad',
};
export const chip = (p) => `<span class="chip ${STATUS_CHIP[p.status] ?? ''}">${esc(p.statusLabel || p.status)}</span>`;

export const DECISION = { carrier: 'в пользу перевозчика', customer: 'в пользу заказчика', partial: 'частично' };
export const TARIFF = { start: 'Старт', business: 'Бизнес', corp: 'Корп' };

/** Расчёт: фактический (после расщепления) или предварительный. */
export function money(p) {
  const s = p.settlement && !p.settlement.planned ? p.settlement : p.preview || p.settlement || null;
  return { s, final: Boolean(p.settlement && !p.settlement.planned) };
}

/** Чек-разбор суммы рейса. */
export function breakdown(p) {
  const { s, final } = money(p);
  if (!s) return `<p class="muted">${esc(p.previewError || 'Расчёт пока недоступен')}</p>`;
  const row = (label, val, cls = '') => `<div class="pm-row ${cls}"><span>${label}</span><b class="mono">${val}</b></div>`;
  return `<div class="pm-receipt">
    ${row('Фрахт', rub(s.freightKop))}
    ${row('Простой сверх норматива', s.demurrageKop ? '+ ' + rub(s.demurrageKop) : rub(0))}
    ${row('Штрафы по правилам', s.penaltyKop ? '− ' + rub(s.penaltyKop) : rub(0))}
    ${row('Итог рейса (перевозчику)', rub(s.carrierKop ?? s.totalKop), 'pm-total')}
    ${row(`Комиссия платформы · ${pct(s.commissionBp)}`, rub(s.commissionKop), s.commissionBp === 0 ? 'pm-zero' : '')}
    ${row('Удержано на номинальном счёте', rub(s.heldKop))}
    ${s.topUpKop ? row('Доначисление при расщеплении', '+ ' + rub(s.topUpKop)) : ''}
    ${s.refundKop ? row('Возврат заказчику', rub(s.refundKop)) : ''}
    <p class="pm-foot muted">${final ? 'Расщепление выполнено' : 'Предварительный расчёт — зафиксируется при расщеплении'}${s.decision ? ` · решение арбитра ${esc(DECISION[s.decision] || s.decision)}` : ''}${s.fallback ? ' · fallback, комиссия 0%' : ''}</p>
  </div>`;
}

/** Полоса расщепления: перевозчик / платформа / возврат. */
export function splitBar(p) {
  const { s } = money(p);
  if (!s) return '';
  const total = (s.carrierKop || 0) + (s.commissionKop || 0) + (s.refundKop || 0);
  if (!total) return '';
  const seg = (k, v, label) => (v > 0 ? `<span class="pm-seg pm-${k}" style="flex:${v}" title="${esc(label)}: ${rub(v)}"></span>` : '');
  return `<div class="pm-bar" role="img" aria-label="Перевозчику ${rub(s.carrierKop)}, платформе ${rub(s.commissionKop)}, возврат ${rub(s.refundKop)}">
      ${seg('c', s.carrierKop, 'Перевозчику')}${seg('p', s.commissionKop, 'Платформе')}${seg('r', s.refundKop, 'Возврат заказчику')}
    </div>
    <div class="pm-legend"><span><i class="pm-c"></i>Перевозчику ${rub(s.carrierKop)}</span><span><i class="pm-p"></i>Платформе ${rub(s.commissionKop)}</span>${s.refundKop ? `<span><i class="pm-r"></i>Возврат ${rub(s.refundKop)}</span>` : ''}</div>`;
}

const STEPS = [
  ['reserved', 'Резерв'],
  ['awaiting_acceptance', 'Выгрузка'],
  ['accepted', 'Приёмка'],
  ['settled', 'Расщепление'],
];
const RANK = { new: 0, failed: 0, reserving: 0, reserved: 1, awaiting_acceptance: 2, accepted: 3, settling: 3, settled: 4, settled_manual: 4, disputed: -1, cancelled: -2 };
export function steps(p) {
  const r = RANK[p.status] ?? 0;
  return `<ol class="steps pm-steps">${STEPS.map(([, label], i) => {
    const cls = p.status === 'disputed' && i === 2 ? 'alert' : r > i + 1 || (r === 4 && i === 3) ? 'done' : r === i + 1 ? 'cur' : '';
    return `<li class="${cls}">${label}</li>`;
  }).join('')}</ol>`;
}

export function toast(text, kind = '') {
  let area = document.getElementById('toastArea');
  if (!area) { area = document.createElement('div'); area.id = 'toastArea'; area.className = 'toast-area'; area.setAttribute('aria-live', 'polite'); document.body.append(area); }
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = text;
  area.append(t);
  setTimeout(() => t.remove(), 4500);
}
