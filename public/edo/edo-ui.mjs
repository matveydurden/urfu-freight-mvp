// Карточка документов рейса (ЭДО): общий рендер для страницы /edo/ и панели в карточке рейса кабинета.
// renderEdo(el, { orderId, api, toast }) — api(method, path, body) → JSON (бросает Error с .status).

const KIND_ICON = { contract: 'ДЗ', etrn: 'ТН', upd: 'УПД', invoice: 'СЧ', agent_report: 'ОА', weigh_photo: 'ВЕС' };
const STATUS_TONE = {
  draft: '', sent: 'info', accepted: 'info', arrived: 'info', partially_signed: 'info',
  signed: 'ok', uploaded: 'ok', rejected: 'bad', superseded: '', manual: 'warn',
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rub = (kop) => (kop === null || kop === undefined ? '—' : `${(kop / 100).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽`);
const dt = (v) => (v ? new Date(v).toLocaleString('ru-RU', { timeZone: 'Asia/Yekaterinburg', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
const short = (h) => (h ? `${h.slice(0, 10)}…${h.slice(-6)}` : '—');
const ROLE = { customer: 'Заказчик', carrier: 'Перевозчик', admin: 'Админ', observer: 'Наблюдатель' };

function defaultToast(msg, tone = '') {
  let area = document.querySelector('.toast-area');
  if (!area) { area = document.createElement('div'); area.className = 'toast-area'; document.body.append(area); }
  const t = document.createElement('div');
  t.className = `toast ${tone}`;
  t.textContent = msg;
  area.append(t);
  setTimeout(() => t.remove(), 4200);
}

function dialog(html) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'edo-dialog';
    d.innerHTML = `<form method="dialog" class="form">${html}<div class="btn-row edo-dialog-actions"><button class="btn btn-ghost" value="cancel" type="submit" formnovalidate>Отмена</button><button class="btn btn-primary" value="ok" type="submit">Отправить</button></div></form>`;
    document.body.append(d);
    d.addEventListener('close', () => {
      const ok = d.returnValue === 'ok';
      const data = Object.fromEntries(new FormData(d.querySelector('form')).entries());
      d.remove();
      resolve(ok ? data : null);
    });
    d.showModal();
    d.querySelector('input,textarea')?.focus();
  });
}

function stepsHtml(doc) {
  if (!doc.steps?.length) return '';
  return `<ol class="edo-steps" aria-label="Подписи по ролям">${doc.steps.map((s) => {
    const isTitle = /^T\d$/.test(s.step);
    const waiting = s.next && doc.status !== 'rejected';
    const state = s.signed ? `✓ ${esc(dt(s.signed_at))}` : waiting ? 'ждёт подписи' : '—';
    return `<li class="${s.signed ? 'done' : waiting ? 'next' : ''}${doc.rejection?.step === s.step ? ' rej' : ''}" title="${esc(s.signed ? `Подписано ${dt(s.signed_at)}${s.certificate ? ` · серт. ${s.certificate.serial.slice(0, 8)}…` : ''}` : waiting ? 'Ожидает подписи' : 'Ещё не подписано')}">
      ${isTitle ? `<b>${esc(s.step.replace('T', 'Т'))} · ${esc(ROLE[s.role])}</b><span>${esc(s.label.replace(/^Т\d\s*/, ''))}</span>` : `<b class="edo-role">${esc(s.label)}</b>`}
      <small>${state}</small>
    </li>`;
  }).join('')}</ol>`;
}

function fileLinks(doc) {
  const base = `/api/edo/documents/${encodeURIComponent(doc.id)}/file`;
  const links = [];
  if (doc.mime === 'application/xml') {
    links.push(`<a class="btn btn-ghost btn-sm" href="${base}?file=pdf" target="_blank" rel="noopener">PDF</a>`);
    links.push(`<a class="btn btn-ghost btn-sm" href="${base}" download>XML</a>`);
  } else if (doc.mime === 'application/pdf') {
    links.push(`<a class="btn btn-ghost btn-sm" href="${base}" target="_blank" rel="noopener">PDF</a>`);
  } else {
    links.push(`<a class="btn btn-ghost btn-sm" href="${base}" target="_blank" rel="noopener">Открыть</a>`);
  }
  return links.join('');
}

function docHtml(doc, role) {
  if (doc.missing) {
    return `<article class="edo-doc missing"><div class="edo-ico">${KIND_ICON[doc.kind] || '·'}</div>
      <div class="edo-main"><h4>${esc(doc.kind_title)}</h4><p class="muted small">${esc(doc.hint)}</p></div>
      <div class="edo-acts">${doc.can_generate ? `<button class="btn btn-ghost btn-sm" data-act="generate" data-kind="${esc(doc.kind)}">Сформировать</button>` : ''}</div></article>`;
  }
  const a = doc.actions || {};
  const nx = doc.next_step;
  const signLabel = nx ? (/^T\d$/.test(nx.code) ? `Подписать ${nx.code.replace('T', 'Т')}` : 'Подписать') : '';
  const op = doc.operator;
  const receipts = (op?.receipts || []).slice(-6).reverse();
  return `<article class="edo-doc s-${esc(doc.status)}" data-id="${esc(doc.id)}">
    <div class="edo-ico">${KIND_ICON[doc.kind] || '·'}</div>
    <div class="edo-main">
      <div class="edo-title">
        <h4>${esc(doc.kind_title)}</h4>
        <span class="chip mono">v${doc.version}</span>
        <span class="chip ${STATUS_TONE[doc.status] || ''}">${esc(doc.status_label)}</span>
        ${op?.pending_titles?.length || op?.pending_create ? '<span class="chip warn">ждёт отправки оператору</span>' : ''}
        ${doc.fallback ? '<span class="chip warn">ручной режим</span>' : ''}
      </div>
      ${stepsHtml(doc)}
      ${doc.rejection ? `<p class="notice bad small edo-note">Отказ по шагу ${esc(doc.rejection.step)} (${esc(ROLE[doc.rejection.by_role])}): ${esc(doc.rejection.reason)}</p>` : ''}
      ${doc.correction ? `<p class="muted small edo-note">Исправление № ${doc.version - 1}: ${esc(doc.correction.reason)}</p>` : ''}
      ${doc.vat_warning ? `<p class="notice warn small edo-note">${esc(doc.vat_warning)}</p>` : ''}
      <details class="edo-more">
        <summary><span class="hash">SHA-256 ${esc(short(doc.sha256))}</span></summary>
        <dl class="edo-dl">
          <dt>SHA-256</dt><dd class="hash">${esc(doc.sha256)}</dd>
          <dt>Хранилище</dt><dd class="mono small">${esc(doc.storage_key)}</dd>
          ${doc.provider_doc_id ? `<dt>Оператор</dt><dd class="mono small">${esc(doc.provider_doc_id)}</dd>` : ''}
          ${doc.totals ? `<dt>Итого</dt><dd>${rub(doc.totals.gross)}${doc.totals.vat ? `, НДС ${rub(doc.totals.vat)}` : ', без НДС'}</dd>` : ''}
          ${doc.signatures.map((s) => `<dt>${esc(s.step)}</dt><dd class="small">${esc(ROLE[s.role])} · ${esc(dt(s.signed_at))} · <span class="hash">${esc(short(s.signed_hash))}</span>${s.certificate ? ` · ${esc(s.certificate.subject)}${s.certificate.mock ? ' <span class="chip warn">мок УКЭП</span>' : ''}` : ''}${s.operator_status === 'pending' ? ' · <b>ожидает оператора</b>' : ''} · <a href="/api/edo/documents/${doc.id}/file?file=sig&step=${encodeURIComponent(s.step)}" download>.sig</a>${s.payload?.title_sha256 ? ` · <a href="/api/edo/documents/${doc.id}/file?file=title&step=${encodeURIComponent(s.step)}" download>XML титула</a>` : ''}</dd>`).join('')}
        </dl>
        ${receipts.length ? `<ul class="edo-receipts">${receipts.map((r) => `<li><time>${esc(dt(r.at))}</time> ${esc(r.text)}</li>`).join('')}</ul>` : ''}
        ${doc.versions?.length > 1 ? `<p class="small muted">Версии: ${doc.versions.map((v) => `v${v.version} — ${esc(v.status_label)}`).join(' · ')}</p>` : ''}
      </details>
    </div>
    <div class="edo-acts">
      ${a.can_sign ? `<button class="btn btn-primary btn-sm" data-act="sign" data-step="${esc(nx.code)}">${esc(signLabel)}</button>` : ''}
      ${fileLinks(doc)}
      ${a.can_reject ? '<button class="btn btn-ghost btn-sm" data-act="reject">Отказ</button>' : ''}
      ${a.can_correct && doc.kind !== 'weigh_photo' && (doc.status === 'rejected' || role === 'admin') ? '<button class="btn btn-ghost btn-sm" data-act="correct">Исправить</button>' : ''}
    </div>
  </article>`;
}

function observerHtml(data) {
  return `<div class="notice small">Роль «Наблюдатель»: доступны только обезличенные SHA-256 документов и подписей (без реквизитов и содержимого).</div>
  <div class="table-wrap edo-obs"><table class="tbl"><thead><tr><th>Документ</th><th>v</th><th>Статус</th><th>SHA-256</th><th>Подписи</th></tr></thead><tbody>
  ${data.documents.map((d) => `<tr><td>${esc(d.kind)}</td><td>${d.version}</td><td>${esc(d.status)}</td><td class="hash">${esc(d.sha256)}</td><td class="small">${d.signatures.map((s) => `${esc(s.step)} <span class="hash">${esc(short(s.signed_hash))}</span>`).join('<br>') || '—'}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">Документов нет</td></tr>'}
  </tbody></table></div>`;
}

export async function renderEdo(el, { orderId, api, toast = defaultToast, onChange = null }) {
  el.classList.add('edo');
  el.innerHTML = '<p class="muted">Загрузка документов…</p>';
  let data;
  try { data = await api('GET', `/api/edo/orders/${encodeURIComponent(orderId)}`); } catch (e) {
    el.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
    return;
  }
  if (data.hashes_only) {
    el.innerHTML = `<div class="card-head"><div><p class="kicker">Модуль 4 · ЭДО</p><h3>Хэши документов рейса</h3></div></div>${observerHtml(data)}`;
    return;
  }
  const p = data.permissions;
  const op = data.operator;
  const missing = data.documents.filter((d) => d.missing && d.can_generate);
  const opChip = op.outage_since
    ? `<span class="chip ${op.fallback_recommended ? 'bad' : 'warn'}"><span class="dot"></span>${esc(op.label)}: сбой ${op.outage_hours} ч${op.fallback_recommended ? ' — нужен fallback' : ''}</span>`
    : `<span class="chip ok"><span class="dot"></span>${esc(op.label)}</span>`;
  el.innerHTML = `
    <div class="card-head edo-head">
      <div>
        <p class="kicker">Модуль 4 · Единое окно ЭДО</p>
        <h3>Документы рейса ${esc(data.order.number || '')}</h3>
        <p class="muted small edo-sub">${esc(data.order.from_city)} → ${esc(data.order.to_city)} · ${esc(data.order.customer || '')} · ${esc(data.order.carrier || 'перевозчик не назначен')}${data.order.carrier_vat ? ` (${esc(data.order.carrier_vat)})` : ''}</p>
      </div>
      <div class="btn-row">${opChip}</div>
    </div>
    <div class="btn-row edo-toolbar">
      ${p.can_zip ? `<a class="btn btn-primary" href="/api/edo/orders/${data.order.id}/package.zip" data-act="zip" download>Скачать пакет 115-ФЗ (ZIP)</a>` : ''}
      <button class="btn btn-ghost" data-act="verify" type="button">Проверить целостность</button>
      ${p.can_generate && missing.length ? `<button class="btn btn-ink" data-act="generate-all" type="button">Сформировать (${missing.length})</button>` : ''}
      ${p.can_upload_photo ? '<label class="btn btn-ghost edo-upload">Фото весовой<input type="file" accept="image/jpeg,image/png,image/webp" data-act="photo" hidden></label>' : ''}
      ${(data.documents.some((d) => d.operator?.pending_titles?.length || d.operator?.pending_create)) ? '<button class="btn btn-ghost" data-act="retry" type="button">Повторить отправку оператору</button>' : ''}
      ${p.can_fallback && op.outage_since ? '<button class="btn btn-danger" data-act="fallback" type="button">Ручной fallback</button>' : ''}
    </div>
    <div class="edo-integrity" aria-live="polite"></div>
    <div class="edo-list">${data.documents.map((d) => docHtml(d, data.role)).join('')}</div>
    ${data.telemetry_photos?.length ? `<p class="muted small edo-foot">Фото из PWA водителя: ${data.telemetry_photos.length} (хэши в GPS-логе пакета).</p>` : ''}
  `;

  const reload = async () => { await renderEdo(el, { orderId, api, toast, onChange }); onChange?.(); };
  const run = async (btn, fn, okMsg) => {
    if (btn) btn.disabled = true;
    try { const r = await fn(); if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg, 'ok'); await reload(); } catch (e) { toast(e.message, 'bad'); if (btn) btn.disabled = false; }
  };

  el.querySelector('[data-act="verify"]')?.addEventListener('click', async (ev) => {
    const box = el.querySelector('.edo-integrity');
    ev.currentTarget.disabled = true;
    try {
      const r = await api('GET', `/api/edo/orders/${data.order.id}/verify`);
      box.innerHTML = r.ok
        ? `<div class="notice ok small">Целостность подтверждена: ${r.checked_files} файлов и ${r.checked_signatures} подписей совпадают с SHA-256 в реестре.</div>`
        : `<div class="notice bad small">Расхождение: ${r.mismatches.map((m) => esc(m.path)).join(', ') || 'подписи не прошли проверку'}.</div>`;
    } catch (e) { toast(e.message, 'bad'); }
    ev.currentTarget.disabled = false;
  });
  el.querySelector('[data-act="zip"]')?.addEventListener('click', async (ev) => {
    // предварительная проверка: при расхождении сервер вернёт 409 — показываем причину вместо битого файла
    ev.preventDefault();
    const a = ev.currentTarget;
    try {
      const res = await fetch(a.href, { credentials: 'same-origin' });
      if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || `HTTP ${res.status}`); }
      const blob = await res.blob();
      const name = decodeURIComponent((res.headers.get('content-disposition') || '').match(/filename\*=UTF-8''([^;]+)/)?.[1] || 'package.zip');
      const url = URL.createObjectURL(blob);
      const tmp = Object.assign(document.createElement('a'), { href: url, download: name });
      document.body.append(tmp); tmp.click(); tmp.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast(`Пакет 115-ФЗ сформирован: ${res.headers.get('x-manifest-files')} файлов, хэши сверены`, 'ok');
    } catch (e) { toast(e.message, 'bad'); }
  });
  el.querySelector('[data-act="generate-all"]')?.addEventListener('click', (ev) => run(ev.currentTarget, () => api('POST', `/api/edo/orders/${data.order.id}/generate`, {}), (r) => `Сформировано: ${r.created.length}`));
  el.querySelector('[data-act="retry"]')?.addEventListener('click', (ev) => run(ev.currentTarget, () => api('POST', `/api/edo/orders/${data.order.id}/retry`, {}), 'Отправка повторена'));
  el.querySelector('[data-act="fallback"]')?.addEventListener('click', async (ev) => {
    const f = await dialog('<h3>Ручной fallback</h3><p class="small muted">Документы рейса будут вестись вне оператора ИС ЭПД; модуль платежей получит сигнал fallback.triggered.</p><label class="field"><span>Причина</span><input name="reason" value="Сбой API оператора ИС ЭПД более 4 ч" required></label>');
    if (f) run(ev.currentTarget, () => api('POST', `/api/edo/orders/${data.order.id}/fallback`, { reason: f.reason }), 'Fallback включён');
  });
  el.querySelector('[data-act="photo"]')?.addEventListener('change', async (ev) => {
    const file = ev.currentTarget.files[0];
    if (!file) return;
    const b64 = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(file); });
    run(null, () => api('POST', `/api/edo/orders/${data.order.id}/photos`, { filename: file.name, contentType: file.type, dataBase64: b64 }), 'Фото весовой загружено, хэш записан');
  });
  el.querySelectorAll('[data-act="generate"]').forEach((b) => b.addEventListener('click', () => run(b, () => api('POST', `/api/edo/orders/${data.order.id}/generate`, { kinds: [b.dataset.kind] }), 'Документ сформирован')));
  el.querySelectorAll('.edo-doc[data-id]').forEach((card) => {
    const id = card.dataset.id;
    card.querySelector('[data-act="sign"]')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const step = btn.dataset.step;
      let payload = {};
      if (['T2', 'T3', 'T4'].includes(step)) {
        const f = await dialog(`<h3>${esc(btn.textContent)}</h3><p class="small muted">Сведения титула попадут в XML и подписываемое сообщение (УКЭП).</p>
          ${step !== 'T4' ? '<label class="field"><span>Масса фактическая, т</span><input name="weight_t" inputmode="decimal" placeholder="например 19.8"></label>' : ''}
          ${step === 'T2' ? '<label class="field"><span>Пломбы</span><input name="seals" placeholder="№ пломб"></label>' : ''}
          <label class="field"><span>Оговорки / замечания</span><textarea name="remarks" placeholder="Без замечаний"></textarea></label>`);
        if (!f) return;
        payload = { weight_t: f.weight_t ? Number(String(f.weight_t).replace(',', '.')) : undefined, seals: f.seals || undefined, remarks: f.remarks || undefined };
      }
      run(btn, () => api('POST', `/api/edo/documents/${id}/sign`, { step, payload }), (r) => `Подписано: ${r.document.status_label}${r.operator.status === 'pending' ? ' (ждёт оператора)' : ''}`);
    });
    card.querySelector('[data-act="reject"]')?.addEventListener('click', async (ev) => {
      const f = await dialog('<h3>Отказ в подписи</h3><p class="small muted">Отправитель получит уведомление об уточнении и сформирует исправленную версию.</p><label class="field"><span>Причина</span><textarea name="reason" required minlength="3"></textarea></label>');
      if (f) run(ev.currentTarget, () => api('POST', `/api/edo/documents/${id}/reject`, { reason: f.reason }), 'Отказ направлен');
    });
    card.querySelector('[data-act="correct"]')?.addEventListener('click', async (ev) => {
      const f = await dialog('<h3>Исправление документа</h3><p class="small muted">Будет создана новая версия vN+1, текущая — «Заменён». Подписи начнутся заново.</p><label class="field"><span>Причина исправления</span><input name="reason" required minlength="3"></label><label class="field"><span>Масса груза, т (необязательно)</span><input name="cargo_weight_t" inputmode="decimal"></label><label class="field"><span>Адрес выгрузки (необязательно)</span><input name="to_address"></label>');
      if (!f) return;
      const overrides = {};
      if (f.cargo_weight_t) overrides.cargo_weight_t = Number(String(f.cargo_weight_t).replace(',', '.'));
      if (f.to_address) overrides.to_address = f.to_address;
      run(ev.currentTarget, () => api('POST', `/api/edo/documents/${id}/correct`, { reason: f.reason, overrides }), (r) => `Создана версия v${r.document.version}`);
    });
  });
}
