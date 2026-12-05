// Проверка документа любым участником: SHA-256 в браузере → GET /api/dlt/verify?sha256=…
import { get, esc, dt } from '/ui/api.js';
import { sha256Hex } from '/dlt/sha256.js';

const $ = (s) => document.querySelector(s);
const DOC = { etrn: 'ЭТрН', upd: 'УПД', weight_photo: 'Фото весов' };

function render(html) {
  $('#result').innerHTML = html;
}

async function check(hash, fileName = null) {
  const h = String(hash).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) {
    render('<div class="notice bad">Нужен SHA-256: ровно 64 символа 0–9, a–f.</div>');
    return;
  }
  render('<p class="muted">Проверяем…</p>');
  let r;
  try {
    r = await get(`/api/dlt/verify?sha256=${h}`);
  } catch (e) {
    render(`<div class="notice bad">${esc(e.message)}</div>`);
    return;
  }
  const head = `${fileName ? `<p class="small muted">Файл: ${esc(fileName)}</p>` : ''}<p class="small muted">SHA-256</p><div class="hash-out">${esc(h)}</div>`;
  if (!r.found) {
    render(`<div class="result"><div class="verdict bad"><p class="big">✗ Не найден в реестре</p><p class="small">Документ с таким хэшем не записывался. Если это ЭТрН/УПД рейса — значит файл изменён после подписи (даже один байт меняет хэш) или ещё не подписан.</p></div>${head}</div>`);
    return;
  }
  const rows = r.matches.map((m) => {
    const conf = m.observer_confirmations.length
      ? m.observer_confirmations.map((c) => `<span class="chip ${c.confirmed ? 'ok' : 'bad'}">${c.confirmed ? '✓' : '✗'} ${esc(c.node)}</span>`).join(' ')
      : '<span class="chip">Fabric: подтверждено политикой канала</span>';
    return `<dl class="kv" style="margin-top:12px">
      <dt>Документ</dt><dd>${esc(DOC[m.doc_type] || m.doc_type)}</dd>
      <dt>Рейс</dt><dd><a class="mono" href="/dlt/?order=${encodeURIComponent(m.order_id)}">${esc(m.order_id)}</a></dd>
      <dt>Подписан</dt><dd>${dt(m.signed_at)}</dd>
      <dt>Записан</dt><dd>${dt(m.anchored_at)} · блок #${m.block_index}</dd>
      <dt>Хэш блока</dt><dd class="hash">${esc(m.block_hash)}</dd>
      <dt>Наблюдатель</dt><dd>${conf}</dd>
    </dl>`;
  }).join('');
  const allConfirmed = r.matches.every((m) => m.observer_confirmations.every((c) => c.confirmed));
  render(`<div class="result"><div class="verdict ${allConfirmed ? 'ok' : 'bad'}"><p class="big">${allConfirmed ? '✓ Подлинный: хэш заякорен' : '⚠ Найден, но реплика наблюдателя расходится'}</p>${rows}</div>${head}</div>`);
}

async function onFile(file) {
  if (!file) return;
  render(`<p class="muted">Считаем SHA-256 файла «${esc(file.name)}»…</p>`);
  const buf = new Uint8Array(await file.arrayBuffer());
  const h = await sha256Hex(buf);
  $('#hashInput').value = h;
  await check(h, file.name);
}

$('#file').addEventListener('change', (e) => onFile(e.target.files[0]));
const drop = $('#drop');
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => onFile(e.dataTransfer.files[0]));
$('#hashForm').addEventListener('submit', (e) => { e.preventDefault(); check($('#hashInput').value); });

const q = new URLSearchParams(location.search).get('sha256');
if (q) { $('#hashInput').value = q; check(q); }
