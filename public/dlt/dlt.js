// Обозреватель реестра DLT (наблюдатель / админ; заказчик и перевозчик — только свои рейсы по order_id).
import { get, post, esc, rub, dt, hm, short, toast, STATUS_LABEL } from '/ui/api.js';

const $ = (s) => document.querySelector(s);
const KIND = {
  terms: ['Условия', 'info'], document: ['Документ', 'signal'], status: ['Статус', ''], loading: ['Погрузка', ''],
  unloading: ['Выгрузка', ''], demurrage: ['Простой', 'warn'], authorization: ['PaymentAuthorized', 'ok'], rejection: ['Отказ контракта', 'bad'],
};
const DOC = { etrn: 'ЭТрН', upd: 'УПД', weight_photo: 'Фото весов' };
const REASON = {
  MISSING_TERMS: 'нет условий расчёта (фрахт)', MISSING_DOC_HASH: 'нет хэша документа', HASH_MISMATCH: 'хэш документа не совпадает',
  REPLICA_MISMATCH: 'реплика наблюдателя расходится', STATUS_NOT_UNLOADED: 'рейс ещё не выгружен', DISPUTED: 'открыт спор',
  ALREADY_PAID: 'уже оплачен', CANCELLED: 'рейс отменён', TIMELINE_MISSING: 'нет времени погрузки/выгрузки',
  TIMELINE_INVALID: 'выгрузка раньше погрузки', AMOUNT_MISMATCH: 'сумма не совпадает с формулой', PENALTY_EXCEEDS_AMOUNT: 'штраф больше фрахта и простоя',
  DEMURRAGE_INCONSISTENT: 'минут к оплате больше фактического простоя', INVALID_INPUT: 'некорректные данные',
};
const ISSUE = {
  RECORD_HASH_MISMATCH: 'запись изменена после подписи', BLOCK_HASH_MISMATCH: 'заголовок блока изменён', PREV_HASH_MISMATCH: 'разрыв цепочки (prev_hash)',
  BAD_SIGNATURE: 'неверная подпись узла', UNKNOWN_SIGNER: 'неизвестный подписант', INDEX_GAP: 'пропуск блока', BAD_ENDORSEMENT: 'нет подписи наблюдателя',
  HASH_DIVERGENCE: 'расхождение с репликой наблюдателя', MISSING_ON_OBSERVER: 'блока ещё нет у наблюдателя (отставание)', MISSING_ON_PLATFORM: 'блок есть только у наблюдателя',
};

const st = { node: 'platform', from: null, height: 0, blocks: [], bad: new Set(), user: null, canChain: true };

function summary(r) {
  switch (r.kind) {
    case 'terms': return `фрахт ${rub(r.freight_kop)}${r.demurrage_rate_kop_per_hour ? ` · простой ${rub(r.demurrage_rate_kop_per_hour)}/ч сверх ${r.free_minutes ?? 240} мин` : ''}${r.penalty_kop ? ` · штраф ${rub(r.penalty_kop)}` : ''}`;
    case 'document': return `${esc(DOC[r.doc_type] || r.doc_type)} · <span class="hash">${esc(short(r.doc_hash, 16))}</span>`;
    case 'status': return esc(STATUS_LABEL[r.status] || r.status);
    case 'loading': return `погружен ${dt(r.loaded_at)}`;
    case 'unloading': return `выгружен ${dt(r.unloaded_at)}`;
    case 'demurrage': return `простой ${hm(r.demurrage_minutes)}${r.billable_minutes != null ? ` · к оплате ${r.billable_minutes} мин` : ''}`;
    case 'authorization': return `<b>${rub(r.amount_kop, true)}</b> = ${rub(r.freight_kop)} + ${rub(r.demurrage_kop, true)} − ${rub(r.penalty_kop)}`;
    case 'rejection': return (r.reason_codes || []).map((c) => esc(REASON[c] || c)).join('; ');
    default: return '';
  }
}

function kindChip(kind) {
  const [label, cls] = KIND[kind] || [kind, ''];
  return `<span class="chip ${cls}">${esc(label)}</span>`;
}

function blockRow(b) {
  const bad = st.bad.has(b.index);
  const replica = b.replica_match === undefined ? '' : b.replica_match === null ? '<span class="chip">нет</span>' : b.replica_match ? '<span class="chip ok">✓ совпадает</span>' : '<span class="chip bad">✗ расходится</span>';
  return `<tr class="click ${bad ? 'bad' : ''}" data-idx="${b.index}">
    <td class="idx">${b.index}</td>
    <td class="nowrap">${dt(b.timestamp)}</td>
    <td>${kindChip(b.record.kind)}</td>
    <td><button class="order-link" type="button" data-order="${esc(b.record.order_id)}">${esc(short(b.record.order_id, 8))}</button></td>
    <td class="payload">${summary(b.record)}</td>
    <td><span class="hash">${esc(short(b.hash, 12))}</span></td>
    <td>${replica || (bad ? '<span class="chip bad">✗</span>' : '<span class="chip ok">✓</span>')}</td>
  </tr>`;
}

function detailRow(b) {
  const pretty = JSON.stringify({ index: b.index, timestamp: b.timestamp, prev_hash: b.prev_hash, record_hash: b.record_hash, hash: b.hash, signer: b.signer, signature: b.signature, endorsement: b.endorsement, idempotency_key: b.idempotency_key, record: b.record }, null, 2);
  return `<tr class="detail" data-detail="${b.index}"><td colspan="7"><pre>${esc(pretty)}</pre></td></tr>`;
}

async function loadStatus() {
  const s = await get('/api/dlt/status');
  const p = s.platform || {};
  const o = (s.observers || [])[0];
  $('#nodes').innerHTML = `
    <div class="stat"><small>Узел платформы</small><b>${p.height ?? '—'} блоков</b><span class="hash">head ${esc(short(p.head, 16))}</span><span class="hash">ключ ${esc(p.fingerprint || '—')}</span></div>
    <div class="stat"><small>Узел-наблюдатель</small><b>${o ? `${o.height} блоков` : '—'}</b><span class="hash">head ${esc(short(o?.head, 16))}</span><span class="hash">${o ? `ключ ${esc(o.fingerprint)} · тревог ${o.alerts}` : ''}</span></div>
    <div class="stat" id="integrityStat"><small>Целостность</small><b>не проверялась</b><span>нажмите «Проверить целостность»</span></div>
    <div class="stat"><small>Реестр</small><b>${esc(s.kind === 'fabric' ? 'Hyperledger Fabric' : 'LocalLedger')}</b><span>${esc(s.store || s.channel || '')} · ${esc(s.contract_version)} · ${esc(s.schema)}</span></div>`;
  st.height = p.height || 0;
}

async function checkIntegrity({ quiet = false } = {}) {
  let v;
  try {
    v = await get('/api/dlt/integrity');
  } catch (e) {
    if (e.status === 403) return null;
    throw e;
  }
  st.bad = new Set([...v.platform.issues.map((i) => i.index), ...v.divergences.filter((d) => d.code !== 'MISSING_ON_OBSERVER').map((d) => d.index), ...v.observers.flatMap((o) => o.issues.map((i) => i.index))]);
  const el = $('#integrityStat');
  const lag = !v.ok && !v.tampered;
  if (el) {
    el.className = `stat ${v.ok ? 'ok' : lag ? 'warn' : 'bad'}`;
    el.innerHTML = `<small>Целостность</small><b>${v.ok ? '✓ цепочки совпадают' : lag ? 'наблюдатель отстаёт' : '✗ обнаружена подмена'}</b><span>проверено ${dt(v.checked_at)}</span>`;
  }
  const box = $('#integrity');
  if (v.ok) {
    box.className = 'card integrity ok hidden';
    if (!quiet) toast('Целостность подтверждена: подписи, prev_hash и реплика наблюдателя совпадают', 'ok');
  } else {
    box.className = `card integrity ${lag ? '' : 'bad'}`;
    const all = [...v.platform.issues.map((i) => ({ ...i, node: v.platform.node })), ...v.observers.flatMap((o) => o.issues.map((i) => ({ ...i, node: o.node })))];
    const issues = groupIssues(all).map((g) => `<li>${esc(g.range)}: ${esc(ISSUE[g.code] || g.code)} (узел ${esc(g.node)})</li>`).join('');
    const total = new Set([...all.map((i) => i.index), ...v.divergences.map((d) => d.index)]).size;
    box.innerHTML = `<div class="card-head"><h2>${lag ? 'Наблюдатель отстаёт' : 'Обнаружено расхождение'}</h2><span class="chip ${lag ? 'warn' : 'bad'}">затронуто блоков: ${total}</span></div>
      ${issues ? `<ul class="small">${issues}</ul>` : ''}
      <div class="diff-list">${v.divergences.slice(0, 12).map((d) => `<div class="diff"><b class="idx">#${d.index}</b>
        <span class="k">причина</span><span class="v">${esc(ISSUE[d.code] || d.code)}${d.order_id ? ` · рейс ${esc(short(d.order_id, 8))}` : ''}</span>
        <span class="k">платформа</span><span class="v bad">${esc(d.platform_hash || '—')}</span>
        <span class="k">наблюдатель</span><span class="v ok">${esc(d.observer_hash || '—')}</span></div>`).join('')}</div>`;
  }
  return v;
}

/** Группирует проблемы по (узел, код) в диапазоны индексов: «блоки #1–15». */
function groupIssues(list) {
  const groups = new Map();
  for (const i of list) {
    const k = `${i.node}|${i.code}`;
    if (!groups.has(k)) groups.set(k, { node: i.node, code: i.code, idx: [] });
    groups.get(k).idx.push(i.index);
  }
  return [...groups.values()].map((g) => {
    const xs = [...new Set(g.idx)].sort((a, b) => a - b);
    const parts = [];
    for (let i = 0; i < xs.length; i += 1) {
      let j = i;
      while (j + 1 < xs.length && xs[j + 1] === xs[j] + 1) j += 1;
      parts.push(i === j ? `#${xs[i]}` : `#${xs[i]}–${xs[j]}`);
      i = j;
    }
    return { ...g, range: `${xs.length > 1 ? 'блоки' : 'блок'} ${parts.join(', ')}` };
  });
}

async function loadChain({ append = false } = {}) {
  const limit = 50;
  const q = new URLSearchParams({ limit: String(limit) });
  if (st.node === 'observer') q.set('node', 'observer');
  if (append && st.from > 1) q.set('from', String(Math.max(1, st.from - limit)));
  let r;
  try {
    r = await get(`/api/dlt/blocks?${q}`);
  } catch (e) {
    if (e.status === 403) {
      st.canChain = false;
      $('#chainBody').innerHTML = '<tr><td colspan="7"><div class="notice">Полная цепочка доступна наблюдателю и админу. Свой рейс можно найти по order_id выше.</div></td></tr>';
      return;
    }
    throw e;
  }
  const blocks = r.blocks.slice().reverse(); // новые сверху
  if (append) {
    const keep = new Set(st.blocks.map((b) => b.index));
    st.blocks = st.blocks.concat(blocks.filter((b) => !keep.has(b.index)));
  } else st.blocks = blocks;
  st.from = Math.min(...st.blocks.map((b) => b.index), r.from);
  $('#chainBody').innerHTML = st.blocks.length ? st.blocks.map(blockRow).join('') : '<tr><td colspan="7"><div class="empty">Реестр пуст — блоки появятся с первыми событиями рейсов</div></td></tr>';
  $('#btnMore').classList.toggle('hidden', !(st.from > 1));
}

async function openOrder(orderId) {
  const id = String(orderId || '').trim();
  if (!id) return;
  $('#orderInput').value = id;
  const view = $('#orderView');
  view.innerHTML = '<p class="muted">Загрузка…</p>';
  let r;
  try {
    r = await get(`/api/dlt/orders/${encodeURIComponent(id)}`);
  } catch (e) {
    view.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
    return;
  }
  history.replaceState(null, '', `?order=${encodeURIComponent(id)}`);
  if (!r.blocks.length) {
    view.innerHTML = '<div class="empty">По этому order_id в реестре нет записей</div>';
    return;
  }
  const s = r.state;
  const c = r.contract_preview;
  const docs = ['etrn', 'upd', 'weight_photo'].map((t) => `<dt>${DOC[t]}</dt><dd>${s.doc_hashes[t] ? `<span class="hash">${esc(s.doc_hashes[t])}</span>` : '<span class="chip warn">нет</span>'}</dd>`).join('');
  let verdict = '';
  if (s.authorization) {
    const a = s.authorization;
    verdict = `<div class="verdict ok"><h3>PaymentAuthorized выдан</h3><p class="formula">${rub(a.freight_kop)} + ${rub(a.demurrage_kop, true)} − ${rub(a.penalty_kop)} = ${rub(a.amount_kop, true)}</p><p class="small muted">${dt(a.at)} · простой к оплате ${a.billable_minutes} мин · сигнал отправлен платёжному модулю</p></div>`;
  } else if (c && c.ok) {
    verdict = `<div class="verdict ok"><h3>Контракт выдаст PaymentAuthorized</h3><p class="formula">${rub(c.breakdown.freight_kop)} + ${rub(c.breakdown.demurrage_kop, true)} − ${rub(c.breakdown.penalty_kop)} = ${rub(c.amount_kop, true)}</p></div>`;
  } else if (c) {
    verdict = `<div class="verdict bad"><h3>Оплата пока не авторизуется</h3><ul>${c.reasons.map((x) => `<li>${esc(REASON[x.code] || x.code)}${x.doc_type ? ` — ${DOC[x.doc_type] || x.doc_type}` : ''}</li>`).join('')}</ul></div>`;
  }
  const mismatches = r.blocks.filter((b) => b.replica_match === false).length;
  view.innerHTML = `<div class="order-grid">
      <div>
        <dl class="kv">
          <dt>order_id</dt><dd class="mono">${esc(r.order_id)}</dd>
          <dt>Статус</dt><dd>${esc(STATUS_LABEL[s.status] || s.status || '—')}</dd>
          ${docs}
          <dt>Погрузка</dt><dd>${dt(s.loaded_at)}</dd>
          <dt>Выгрузка</dt><dd>${dt(s.unloaded_at)}</dd>
          <dt>Простой</dt><dd>${hm(s.demurrage_minutes)}${s.billable_minutes != null ? ` · к оплате ${s.billable_minutes} мин` : ''}</dd>
          <dt>Фрахт</dt><dd>${s.terms ? rub(s.terms.freight_kop) : '—'}${s.terms?.penalty_kop ? ` · штраф ${rub(s.terms.penalty_kop)}` : ''}</dd>
          <dt>Реплика</dt><dd>${mismatches ? `<span class="chip bad">✗ расходится блоков: ${mismatches}</span>` : '<span class="chip ok">✓ все блоки совпадают у наблюдателя</span>'}</dd>
        </dl>
      </div>
      <div>${verdict}</div>
    </div>
    <div class="table-wrap" style="margin-top:14px"><table class="tbl chain"><thead><tr><th>#</th><th>Время</th><th>Событие</th><th>Рейс</th><th>Данные</th><th>Хэш блока</th><th>Реплика</th></tr></thead>
    <tbody>${r.blocks.slice().reverse().map(blockRow).join('')}</tbody></table></div>`;
}

function toggleDetail(tr) {
  const idx = Number(tr.dataset.idx);
  const next = tr.nextElementSibling;
  if (next && next.dataset.detail === String(idx)) { next.remove(); return; }
  const b = st.blocks.find((x) => x.index === idx);
  if (b) tr.insertAdjacentHTML('afterend', detailRow(b));
}

document.addEventListener('click', (e) => {
  const link = e.target.closest('[data-order]');
  if (link) { e.preventDefault(); openOrder(link.dataset.order); $('#orderView').scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
  const tr = e.target.closest('#chainBody tr.click');
  if (tr) toggleDetail(tr);
});

$('#searchForm').addEventListener('submit', (e) => { e.preventDefault(); openOrder($('#orderInput').value); });
$('#btnCheck').addEventListener('click', async () => {
  try { await checkIntegrity(); await loadStatus(); await checkIntegrity({ quiet: true }); await loadChain(); } catch (err) { toast(err.message, 'bad'); }
});
$('#btnMore').addEventListener('click', () => loadChain({ append: true }).catch((err) => toast(err.message, 'bad')));
document.querySelectorAll('[data-node]').forEach((b) => b.addEventListener('click', () => {
  st.node = b.dataset.node;
  document.querySelectorAll('[data-node]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  loadChain().catch((err) => toast(err.message, 'bad'));
}));

async function demo(action, body) {
  try {
    const r = await post(`/api/dlt/demo/${action}`, body);
    toast(action === 'heal' ? `Восстановлено блоков: ${r.fixed.length}` : `Блок #${r.index} подменён (${r.mode === 'resign' ? 'с переподписью' : 'без пересчёта хэшей'})`, action === 'heal' ? 'ok' : 'bad');
    await loadStatus();
    await checkIntegrity({ quiet: true });
    await loadChain();
    if ($('#orderInput').value) openOrder($('#orderInput').value);
  } catch (err) { toast(err.message, 'bad'); }
}
document.querySelectorAll('[data-tamper]').forEach((b) => b.addEventListener('click', () => {
  const index = Number($('#tamperIndex').value) || undefined;
  demo('tamper', { index, mode: b.dataset.tamper });
}));
$('#btnHeal').addEventListener('click', () => demo('heal', {}));

window.addEventListener('rk:user', async (e) => {
  st.user = e.detail;
  if (st.user?.role === 'admin') $('#demo').classList.remove('hidden');
  try {
    await loadStatus();
    await checkIntegrity({ quiet: true });
    await loadChain();
    const q = new URLSearchParams(location.search).get('order');
    if (q) openOrder(q);
  } catch (err) {
    toast(err.message, 'bad');
  }
});
