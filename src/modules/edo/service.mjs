// Сервис ЭДО: единая карточка документов рейса, генерация версий, подпись по ролям (титулы ЭТрН),
// отказ/исправление, оператор ИС ЭПД, целостность хэшей, пакет 115-ФЗ (ZIP).
// Не зависит от HTTP: вход — (user, параметры), выход — данные; ошибки — err.statusCode.
import { KINDS, GENERATED_KINDS, STATUS_LABELS, stepsOf, nextStep, statusAfter, assertCanSign, assertCanReject, assertCanCorrect, signatureSummary, roleLabel } from './lib/workflow.mjs';
import { buildDocData, renderDocument, DEFAULT_PLATFORM } from './lib/documents.mjs';
import { buildTitleXml } from './lib/etrn-xml.mjs';
import { createZip, readZip } from './lib/zip.mjs';
import { normalizeTelemetry, telemetryCsv, telemetryGeoJson } from './lib/gps.mjs';
import { buildKycStatement } from './lib/redact.mjs';
import { sha256Hex, canonicalJson, iso, initials } from './lib/util.mjs';
import { objectKey } from './adapters/storage.mjs';

const err = (statusCode, message, extra) => Object.assign(new Error(message), { statusCode }, extra ? { extra } : {});

/** Документы, которые идут через оператора ИС ЭПД / ЭДО */
const OPERATOR_KINDS = new Set(['etrn', 'upd']);
/** Документы, формируемые только после выгрузки (услуга оказана) */
const AFTER_UNLOAD = new Set(['upd', 'invoice', 'agent_report']);
const UNLOADED_STATUSES = new Set(['unloaded', 'paid', 'dispute']);
/** Поля рейса, которые можно уточнить при исправлении документа */
const CORRECTABLE = ['cargo_weight_t', 'metal_type', 'from_address', 'to_address', 'loading_at'];
/** Соответствие kind ядра → doc_type DLT */
const DLT_DOC_TYPE = { etrn: 'etrn', upd: 'upd', weigh_photo: 'weight_photo' };

const PHOTO_MIME = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export function createEdoService({ repo, sources, storage, signer, operator, events = null, clock = { now: () => new Date() }, config = {}, log = null, canAccessOrder = null }) {
  const env = config.raw || process.env;
  const vatBaseRate = Number(env.EDO_VAT_BASE_RATE || 22);
  const pricesIncludeVat = env.EDO_PRICES_INCLUDE_VAT !== '0';
  const outageHours = Number(config.fallbackOutageHours || env.FALLBACK_OUTAGE_HOURS || 4);

  // ---------- доступ ----------
  function accessOrder(user, order) {
    if (!user) return false;
    if (canAccessOrder) return canAccessOrder(user, order);
    if (user.role === 'admin') return true;
    if (user.role === 'customer') return !!user.org_id && order.customer_org_id === user.org_id;
    if (user.role === 'carrier') return order.driver_user_id === user.id || (!!user.org_id && order.carrier_org_id === user.org_id);
    return false;
  }

  /**
   * mode: 'read' — карточка/скачивание, 'hashes' — только хэши (наблюдатель тоже), 'zip' — пакет 115-ФЗ.
   */
  async function loadOrderFor(user, orderId, mode = 'read') {
    if (!user) throw err(401, 'Требуется вход');
    const order = await sources.getOrder(orderId);
    if (!order) throw err(404, 'Рейс не найден');
    if (user.role === 'observer') {
      if (mode === 'hashes') return order;
      throw err(403, 'Наблюдателю доступны только обезличенные хэши документов');
    }
    if (!accessOrder(user, order)) throw err(404, 'Рейс не найден');
    if (mode === 'zip' && !['customer', 'admin'].includes(user.role)) throw err(403, 'Пакет 115-ФЗ скачивают заказчик и админ');
    return order;
  }

  async function partiesOf(order) {
    const [customer, carrier, vehicle, driver, platform] = await Promise.all([
      sources.getOrg(order.customer_org_id),
      order.carrier_org_id ? sources.getOrg(order.carrier_org_id) : null,
      order.vehicle_id ? sources.getVehicle(order.vehicle_id) : null,
      order.driver_user_id ? sources.getUser(order.driver_user_id) : null,
      sources.getPlatformOrg(),
    ]);
    return { order, customer, carrier, vehicle, driver, platform: platform || DEFAULT_PLATFORM };
  }

  function orgForRole(p, role) {
    if (role === 'customer') return p.customer;
    if (role === 'carrier') return p.carrier;
    if (role === 'admin') return p.platform;
    return null;
  }

  // ---------- хранилище ----------
  async function putFile(key, data, mime, metadata = {}) {
    const r = await storage.putObject({ key, body: data, contentType: mime, metadata });
    return { key, sha256: sha256Hex(data), size: data.length, mime, etag: r?.etag || null };
  }

  async function readFile(key) {
    const o = await storage.getObject(key);
    return Buffer.isBuffer(o.body) ? o.body : Buffer.from(o.body);
  }

  /** Перечитать объект и сверить SHA-256 с записанным */
  async function checkFile(key, expected) {
    try {
      const data = await readFile(key);
      const actual = sha256Hex(data);
      return { key, expected, actual, ok: actual === expected, data };
    } catch (e) {
      return { key, expected, actual: null, ok: false, error: e.statusCode === 404 ? 'объект отсутствует в хранилище' : e.message };
    }
  }

  // ---------- оператор ----------
  async function noteOutage(e) {
    if (e?.code !== 'OPERATOR_UNAVAILABLE') return false;
    const cur = await repo.getKv('operator_outage');
    if (!cur?.since) await repo.setKv('operator_outage', { since: clock.now().toISOString(), provider: operator.provider });
    return true;
  }
  async function clearOutage() {
    const cur = await repo.getKv('operator_outage');
    if (cur?.since) await repo.setKv('operator_outage', { since: null, last_recovered_at: clock.now().toISOString() });
  }

  async function operatorCall(doc, op, fn) {
    try {
      const r = await fn();
      await clearOutage();
      await repo.logOperator({ order_id: doc.order_id, document_id: doc.id, provider: operator.provider, op, ok: true, receipts: r.receipts || [] });
      return { ok: true, ...r };
    } catch (e) {
      const outage = await noteOutage(e);
      await repo.logOperator({ order_id: doc.order_id, document_id: doc.id, provider: operator.provider, op, ok: false, error: e.message });
      if (outage) return { ok: false, pending: true, error: e.message };
      throw e;
    }
  }

  // ---------- версии документов ----------
  function latestByKind(rows) {
    const map = new Map();
    for (const r of rows) {
      if (r.status === 'superseded') continue;
      const cur = map.get(r.kind);
      if (!cur || r.version > cur.version) map.set(r.kind, r);
    }
    return map;
  }

  async function createVersion(order, kind, { user = null, correction = null } = {}) {
    if (!GENERATED_KINDS.includes(kind)) throw err(400, `Тип документа ${kind} не генерируется`);
    const rows = (await repo.listDocuments(order.id)).filter((r) => r.kind === kind);
    const version = rows.reduce((m, r) => Math.max(m, r.version), 0) + 1;
    const p = await partiesOf(order);
    const overrides = { ...(rows.find((r) => r.version === version - 1)?.meta?.overrides || {}), ...(correction?.overrides || {}) };
    const issuedAt = clock.now();
    const d = buildDocData({ ...p, order: { ...order, ...overrides } }, { issuedAt, version, correction, vatBaseRate, pricesIncludeVat });
    const out = renderDocument(kind, d, { guidSeed: sha256Hex(`${order.id}:${kind}:${version}`) });
    // сначала фиксируем версию в БД (уникальный индекс защищает от гонки), потом пишем объекты —
    // иначе параллельная генерация могла бы перезаписать файл с другим хэшем
    const plan = (data, mime, ext, suffix = '') => ({ key: objectKey(order.id, kind, version, ext, suffix), data, mime, sha256: sha256Hex(data), size: data.length });
    const main = plan(out.main.data, out.main.mime, out.main.ext);
    const extras = out.extra.map((x) => plan(x.data, x.mime, x.ext, x.suffix));
    const files = extras.map((x) => ({ role: 'visualization', key: x.key, sha256: x.sha256, size: x.size, mime: x.mime }));
    const meta = {
      ...out.meta,
      issued_at: issuedAt.toISOString(),
      files,
      overrides,
      correction: correction ? { reason: correction.reason, base_version: version - 1, by_role: user?.role || 'system' } : null,
      vat_warning: kind === 'upd' ? d.vat.warning || null : undefined,
    };
    let doc = await repo.insertDocument({
      order_id: order.id,
      kind,
      title: `${KINDS[kind].title}${version > 1 ? ` (исправление № ${version - 1})` : ''}`,
      version,
      storage_key: main.key,
      mime: main.mime,
      size_bytes: main.size,
      sha256: main.sha256,
      status: 'draft',
      provider: OPERATOR_KINDS.has(kind) ? operator.provider : 'platform',
      meta,
      created_by: user?.id || null,
    });
    for (const f of [main, ...extras]) await putFile(f.key, f.data, f.mime, { order_id: order.id, kind, version: String(version) });
    for (const prev of rows.filter((r) => r.status !== 'superseded')) {
      await repo.updateDocument(prev.id, { status: 'superseded', meta: { ...prev.meta, superseded_by: doc.id, superseded_at: issuedAt.toISOString() } });
    }
    if (OPERATOR_KINDS.has(kind)) {
      const r = await operatorCall(doc, 'create', () => operator.createDocument({ orderId: order.id, kind, version, fileId: meta.file_id, sha256: main.sha256, content: out.main.data }));
      doc = await repo.updateDocument(doc.id, {
        provider_doc_id: r.ok ? r.provider_doc_id : null,
        meta: { ...doc.meta, operator: { status: r.ok ? r.status : 'pending', pending_create: !r.ok, receipts: r.receipts || [] } },
      });
    }
    return doc;
  }

  async function generate(user, orderId, { kinds = null } = {}) {
    const order = await loadOrderFor(user, orderId);
    if (user.role !== 'admin' && user.role !== 'customer' && user.role !== 'system') throw err(403, 'Формировать документы может заказчик или админ');
    return generateFor(order, { kinds, user });
  }

  async function generateFor(order, { kinds = null, user = null } = {}) {
    if (!order.carrier_org_id) throw err(409, 'Перевозчик ещё не назначен — документы формируются после выбора водителя');
    const wanted = (kinds && kinds.length ? kinds : GENERATED_KINDS).filter((k) => GENERATED_KINDS.includes(k));
    const existing = latestByKind(await repo.listDocuments(order.id));
    const created = [];
    const skipped = [];
    for (const kind of wanted) {
      if (existing.has(kind)) { skipped.push({ kind, reason: 'уже сформирован (для изменения используйте исправление)' }); continue; }
      if (AFTER_UNLOAD.has(kind) && !UNLOADED_STATUSES.has(order.status)) { skipped.push({ kind, reason: 'формируется после выгрузки' }); continue; }
      try {
        const doc = await createVersion(order, kind, { user });
        created.push(publicDoc(doc, []));
      } catch (e) {
        // параллельное автоформирование уже создало эту версию (уникальный индекс) — не ошибка
        if (e.statusCode === 409) { skipped.push({ kind, reason: 'уже сформирован' }); continue; }
        throw e;
      }
    }
    return { created, skipped };
  }

  // ---------- подпись ----------
  async function sign(user, documentId, { step = null, payload = {} } = {}) {
    const doc = await repo.getDocument(documentId);
    if (!doc) throw err(404, 'Документ не найден');
    const order = await loadOrderFor(user, doc.order_id);
    const allSigs = await repo.listSignatures(order.id);
    const sigs = allSigs.filter((s) => s.document_id === doc.id);
    const st = assertCanSign(doc, sigs, user.role, step);

    // подписываем только то, что лежит в хранилище и совпадает с записанным хэшем
    const chk = await checkFile(doc.storage_key, doc.sha256);
    if (!chk.ok) throw err(409, `Целостность нарушена: файл ${doc.storage_key} не совпадает с хэшем — подпись запрещена`, { integrity: [strip(chk)] });

    const p = await partiesOf(order);
    const signedAt = clock.now();
    const titlePayload = cleanPayload(payload, signedAt);
    let titleFile = null;
    if (doc.kind === 'etrn' && st.code !== 'T1') {
      const d = buildDocData(p, { issuedAt: doc.meta?.issued_at, version: doc.version, vatBaseRate, pricesIncludeVat });
      const { xml, fileId } = buildTitleXml(d, {
        step: st.code,
        baseFileId: doc.meta?.file_id,
        baseSha256: doc.sha256,
        payload: titlePayload,
        signer: { roleLabel: st.label, inn: orgForRole(p, user.role)?.inn },
      });
      const data = Buffer.from(xml, 'utf8');
      titleFile = { file_id: fileId, key: objectKey(order.id, doc.kind, doc.version, 'xml', `.${st.code}`), sha256: sha256Hex(data), size: data.length, mime: 'application/xml', data };
    }
    const message = canonicalJson({
      document_id: doc.id,
      order_id: order.id,
      kind: doc.kind,
      version: doc.version,
      sha256: doc.sha256,
      step: st.code,
      role: user.role,
      title_sha256: titleFile?.sha256 || null,
      payload: titlePayload,
      signed_at: signedAt.toISOString(),
    });
    const signedHash = sha256Hex(message);
    const org = orgForRole(p, user.role);
    const signerInfo = { user_id: user.id, role: user.role, org: org ? { inn: org.inn, name: org.name } : null, person: initials(user.full_name || user.fullName || '') };
    const s = await signer.sign({ digest: signedHash, signer: signerInfo });

    let operatorStatus = 'local';
    let receipts = [];
    if (OPERATOR_KINDS.has(doc.kind) && !doc.meta?.fallback) {
      if (!doc.provider_doc_id) {
        operatorStatus = 'pending';
      } else {
        const r = await operatorCall(doc, 'title', () => operator.sendTitle({
          providerDocId: doc.provider_doc_id, kind: doc.kind, step: st.code, sha256: doc.sha256, signedHash, signature: s.signature,
          knownSteps: sigs.filter((x) => x.operator_status === 'delivered').map((x) => x.step),
        }));
        operatorStatus = r.ok ? 'delivered' : 'pending';
        receipts = r.receipts || [];
      }
    }

    const sigKey = objectKey(order.id, doc.kind, doc.version, 'sig.json', `.${st.code}`);
    const sigFile = { format: 'reyskontrol.signature/1', message: JSON.parse(message), signed_hash: signedHash, algorithm: s.algorithm, signature: s.signature, certificate: s.certificate, signer: { role: user.role, org_inn: org?.inn || null } };
    const sigData = Buffer.from(`${JSON.stringify(sigFile, null, 2)}\n`, 'utf8');
    const sigStored = { key: sigKey, sha256: sha256Hex(sigData) };
    const titleMeta = titleFile ? { file_id: titleFile.file_id, key: titleFile.key, sha256: titleFile.sha256, size: titleFile.size, mime: titleFile.mime } : null;

    const sig = await repo.insertSignature({
      document_id: doc.id,
      order_id: order.id,
      step: st.code,
      role: user.role,
      user_id: user.id,
      signer_org_id: org?.id || null,
      signed_hash: signedHash,
      message,
      signature: s.signature,
      algorithm: s.algorithm,
      certificate: s.certificate,
      payload: { ...titlePayload, title_file: titleMeta, sig_file: { key: sigStored.key, sha256: sigStored.sha256 } },
      provider: signer.provider,
      storage_key: sigStored.key,
      operator_status: operatorStatus,
      signed_at: signedAt.toISOString(),
    });
    // объекты пишем после фиксации подписи в БД: параллельный дубль получит 409 и ничего не перезапишет
    if (titleFile) await putFile(titleFile.key, titleFile.data, titleFile.mime, { order_id: order.id, step: st.code });
    await putFile(sigKey, sigData, 'application/json', { order_id: order.id, step: st.code });
    const after = [...sigs, sig];
    const status = statusAfter(doc.kind, after);
    const opMeta = doc.meta?.operator || null;
    const updated = await repo.updateDocument(doc.id, {
      status,
      meta: { ...doc.meta, operator: opMeta ? { ...opMeta, receipts: [...(opMeta.receipts || []), ...receipts], pending_titles: operatorStatus === 'pending' ? [...(opMeta.pending_titles || []), st.code] : opMeta.pending_titles || [] } : opMeta },
    });
    const fully = status === 'signed';
    // document.signed — только когда документ подписан всеми сторонами (для ЭТрН — после Т4):
    // DLT фиксирует хэш, а смарт-контракт открывает PaymentAuthorized по наличию хэшей ЭТрН/УПД
    if (fully) await emit('document.signed', {
      order_id: order.id,
      orderId: order.id,
      document_id: doc.id,
      kind: doc.kind,
      doc_type: DLT_DOC_TYPE[doc.kind] || null,
      version: doc.version,
      sha256: doc.sha256,
      doc_hash: doc.sha256,
      step: st.code,
      role: user.role,
      signed_hash: signedHash,
      title_sha256: titleFile?.sha256 || null,
      steps: after.map((x) => x.step),
      status,
      fully_signed: fully,
      operator_status: operatorStatus,
      signed_at: signedAt.toISOString(),
    });
    return { document: publicDoc(updated, after), signature: publicSig(sig), operator: { status: operatorStatus, receipts } };
  }

  function cleanPayload(payload, at) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const out = { at: iso(p.at) || at.toISOString() };
    if (p.weight_t !== undefined && p.weight_t !== '' && Number.isFinite(Number(p.weight_t))) out.weight_t = Number(p.weight_t);
    if (p.seals) out.seals = String(p.seals).slice(0, 120);
    if (p.remarks) out.remarks = String(p.remarks).slice(0, 500);
    return out;
  }

  async function reject(user, documentId, { reason } = {}) {
    if (!reason || String(reason).trim().length < 3) throw err(400, 'Укажите причину отказа');
    const doc = await repo.getDocument(documentId);
    if (!doc) throw err(404, 'Документ не найден');
    const order = await loadOrderFor(user, doc.order_id);
    const sigs = (await repo.listSignatures(order.id)).filter((s) => s.document_id === doc.id);
    const st = assertCanReject(doc, sigs, user.role);
    let receipts = [];
    if (OPERATOR_KINDS.has(doc.kind) && doc.provider_doc_id && !doc.meta?.fallback) {
      const r = await operatorCall(doc, 'reject', () => operator.reject({ providerDocId: doc.provider_doc_id, kind: doc.kind, step: st.code, reason, knownSteps: sigs.map((s) => s.step) }));
      receipts = r.receipts || [];
    }
    const updated = await repo.updateDocument(doc.id, {
      status: 'rejected',
      meta: {
        ...doc.meta,
        rejection: { step: st.code, reason: String(reason).slice(0, 500), by_role: user.role, at: clock.now().toISOString() },
        operator: doc.meta?.operator ? { ...doc.meta.operator, receipts: [...(doc.meta.operator.receipts || []), ...receipts] } : doc.meta?.operator,
      },
    });
    return { document: publicDoc(updated, sigs) };
  }

  async function correct(user, documentId, { reason, overrides = {} } = {}) {
    if (!reason || String(reason).trim().length < 3) throw err(400, 'Укажите причину исправления');
    const doc = await repo.getDocument(documentId);
    if (!doc) throw err(404, 'Документ не найден');
    const order = await loadOrderFor(user, doc.order_id);
    assertCanCorrect(doc, user.role);
    const clean = {};
    for (const [k, v] of Object.entries(overrides || {})) {
      if (!CORRECTABLE.includes(k)) throw err(400, `Поле ${k} нельзя исправить через документ (допустимо: ${CORRECTABLE.join(', ')})`);
      if (k === 'cargo_weight_t' && !(Number(v) > 0 && Number(v) <= 60)) throw err(400, 'Масса груза: от 0 до 60 т');
      clean[k] = k === 'cargo_weight_t' ? Number(v) : String(v).slice(0, 300);
    }
    const created = await createVersion(order, doc.kind, { user, correction: { reason: String(reason).slice(0, 500), overrides: clean } });
    return { document: publicDoc(created, []), superseded: doc.id };
  }

  // ---------- фото весовой ----------
  async function uploadPhoto(user, orderId, { filename = 'weigh.jpg', contentType = 'image/jpeg', dataBase64 } = {}) {
    const order = await loadOrderFor(user, orderId);
    if (!['carrier', 'admin'].includes(user.role)) throw err(403, 'Фото весовой загружает перевозчик (или админ)');
    const ext = PHOTO_MIME[contentType];
    if (!ext) throw err(400, 'Допустимы JPEG, PNG, WebP');
    if (!dataBase64) throw err(400, 'Нет данных файла (dataBase64)');
    const data = Buffer.from(String(dataBase64).replace(/^data:[^,]+,/, ''), 'base64');
    if (!data.length || data.length > 8 * 1024 * 1024) throw err(400, 'Файл пустой или больше 8 МБ');
    const rows = (await repo.listDocuments(order.id)).filter((r) => r.kind === 'weigh_photo');
    const version = rows.reduce((m, r) => Math.max(m, r.version), 0) + 1;
    const f = await putFile(objectKey(order.id, 'weigh_photo', version, ext), data, contentType, { order_id: order.id });
    const doc = await repo.insertDocument({
      order_id: order.id, kind: 'weigh_photo', title: `Фото весовой № ${version}`, version, storage_key: f.key, mime: contentType, size_bytes: f.size, sha256: f.sha256,
      status: 'uploaded', provider: 'platform', meta: { original_name: String(filename).slice(0, 120), uploaded_at: clock.now().toISOString(), files: [] }, created_by: user.id,
    });
    await emit('document.signed', {
      order_id: order.id, orderId: order.id, document_id: doc.id, kind: 'weigh_photo', doc_type: 'weight_photo', version, sha256: f.sha256, doc_hash: f.sha256,
      step: 'uploaded', role: user.role, signed_hash: f.sha256, status: 'uploaded', fully_signed: true, signed_at: clock.now().toISOString(),
    });
    return { document: publicDoc(doc, []) };
  }

  // ---------- представления ----------
  function strip(c) {
    const { data, ...rest } = c;
    return rest;
  }

  function publicSig(s) {
    return {
      id: s.id, step: s.step, role: s.role, signed_at: s.signed_at, signed_hash: s.signed_hash, algorithm: s.algorithm, provider: s.provider, operator_status: s.operator_status,
      certificate: s.certificate ? { serial: s.certificate.serial, subject: s.certificate.subject_short || s.certificate.subject, issuer: s.certificate.issuer, valid_to: s.certificate.valid_to, mock: !!s.certificate.mock } : null,
      payload: s.payload ? { at: s.payload.at, weight_t: s.payload.weight_t, seals: s.payload.seals, remarks: s.payload.remarks, title_sha256: s.payload.title_file?.sha256 || null } : null,
    };
  }

  function publicDoc(d, sigs = []) {
    const own = sigs.filter((s) => s.document_id === d.id);
    const nx = d.status === 'superseded' ? null : nextStep(d.kind, own);
    return {
      id: d.id,
      order_id: d.order_id,
      kind: d.kind,
      kind_title: KINDS[d.kind]?.title || d.kind,
      title: d.title,
      version: d.version,
      status: d.status,
      status_label: statusLabel(d, own),
      sha256: d.sha256,
      size_bytes: Number(d.size_bytes) || null,
      mime: d.mime,
      storage_key: d.storage_key,
      provider: d.provider,
      provider_doc_id: d.provider_doc_id,
      created_at: d.created_at,
      files: [{ role: 'main', key: d.storage_key, sha256: d.sha256, mime: d.mime }, ...((Array.isArray(d.meta?.files) ? d.meta.files : []).map((f) => ({ role: f.role, key: f.key, sha256: f.sha256, mime: f.mime })))],
      steps: stepsOf(d.kind).length ? signatureSummary(d.kind, own) : [],
      signatures: own.map(publicSig),
      next_step: nx && d.status !== 'rejected' ? { code: nx.code, label: nx.label, role: nx.role } : null,
      rejection: d.meta?.rejection || null,
      correction: d.meta?.correction || null,
      operator: d.meta?.operator ? { status: d.meta.operator.status, pending_create: !!d.meta.operator.pending_create, pending_titles: d.meta.operator.pending_titles || [], receipts: d.meta.operator.receipts || [] } : null,
      fallback: d.meta?.fallback || null,
      superseded_by: d.meta?.superseded_by || null,
      vat_warning: d.meta?.vat_warning || null,
      totals: d.meta?.totals || null,
      external: !KINDS[d.kind],
    };
  }

  function statusLabel(d, sigs) {
    if (d.kind === 'etrn' && !['superseded', 'rejected'].includes(d.status)) {
      const done = stepsOf('etrn').filter((s) => sigs.some((x) => x.step === s.code));
      if (done.length) return done[done.length - 1].statusLabel;
    }
    if (d.status === 'partially_signed') {
      const done = signatureSummary(d.kind, sigs).filter((s) => s.signed).map((s) => s.label);
      return `Подписано: ${done.join(', ')}`;
    }
    return STATUS_LABELS[d.status] || d.status;
  }

  function actionsFor(user, doc) {
    if (!user || user.role === 'observer' || doc.external) return {};
    const st = doc.status;
    const live = !['superseded', 'manual'].includes(st);
    const first = stepsOf(doc.kind)[0];
    const signedAny = doc.steps.some((s) => s.signed);
    return {
      can_sign: live && st !== 'rejected' && !!doc.next_step && doc.next_step.role === user.role,
      can_reject: live && st !== 'rejected' && !!doc.next_step && signedAny && (doc.next_step.role === user.role || user.role === 'admin'),
      can_correct: live && !!first && (first.role === user.role || user.role === 'admin'),
    };
  }

  async function card(user, orderId) {
    if (user?.role === 'observer') return hashes(user, orderId);
    const order = await loadOrderFor(user, orderId);
    const p = await partiesOf(order);
    const rows = await repo.listDocuments(order.id);
    const sigs = await repo.listSignatures(order.id);
    const groups = new Map();
    for (const r of rows) {
      if (!groups.has(r.kind)) groups.set(r.kind, []);
      groups.get(r.kind).push(r);
    }
    const order_ = ['contract', 'etrn', 'upd', 'invoice', 'agent_report', 'weigh_photo'];
    const kinds = [...new Set([...order_, ...groups.keys()])];
    const documents = [];
    for (const kind of kinds) {
      const list = (groups.get(kind) || []).sort((a, b) => b.version - a.version);
      if (kind === 'weigh_photo') {
        for (const r of list) { const pd = publicDoc(r, sigs); documents.push({ ...pd, actions: actionsFor(user, pd), versions: [] }); }
        continue;
      }
      if (!list.length) {
        if (KINDS[kind]) documents.push({ kind, kind_title: KINDS[kind].title, missing: true, can_generate: ['customer', 'admin'].includes(user.role) && !!order.carrier_org_id && (!AFTER_UNLOAD.has(kind) || UNLOADED_STATUSES.has(order.status)), hint: AFTER_UNLOAD.has(kind) && !UNLOADED_STATUSES.has(order.status) ? 'Формируется после выгрузки' : !order.carrier_org_id ? 'После назначения перевозчика' : 'Не сформирован' });
        continue;
      }
      const current = list.find((r) => r.status !== 'superseded') || list[0];
      const pd = publicDoc(current, sigs);
      documents.push({ ...pd, actions: actionsFor(user, pd), versions: list.map((r) => ({ id: r.id, version: r.version, status: r.status, status_label: STATUS_LABELS[r.status] || r.status, sha256: r.sha256, created_at: r.created_at, correction: r.meta?.correction || null })) });
    }
    const telemetryPhotos = normalizeTelemetry(await sources.listTelemetry(order.id)).filter((e) => e.type === 'photo').map((e) => ({ captured_at: e.captured_at, kind: e.kind || null, sha256: e.sha256 }));
    const outage = await operatorState();
    return {
      order: {
        id: order.id, number: order.number, status: order.status, from_city: order.from_city, to_city: order.to_city,
        total_kop: Number(order.total_kop || 0) || null, freight_kop: Number(order.freight_kop), unloaded_at: iso(order.unloaded_at),
        customer: p.customer?.short_name || p.customer?.name || null, carrier: p.carrier?.short_name || p.carrier?.name || null,
        carrier_vat: p.carrier ? (p.carrier.tax_regime === 'vat' ? 'плательщик НДС' : p.carrier.tax_regime === 'no_vat' ? 'без НДС' : 'не определено') : null,
      },
      role: user.role,
      documents,
      telemetry_photos: telemetryPhotos,
      operator: outage,
      permissions: {
        can_generate: ['customer', 'admin'].includes(user.role),
        can_zip: ['customer', 'admin'].includes(user.role),
        can_upload_photo: ['carrier', 'admin'].includes(user.role),
        can_fallback: user.role === 'admin',
      },
    };
  }

  /** Обезличенное представление: только хэши и статусы (наблюдатель — банк/страховая) */
  async function hashes(user, orderId) {
    const order = await loadOrderFor(user, orderId, 'hashes');
    const rows = await repo.listDocuments(order.id);
    const sigs = await repo.listSignatures(order.id);
    return {
      order_id: order.id,
      role: user.role,
      hashes_only: true,
      documents: rows.map((r) => ({
        kind: r.kind,
        version: r.version,
        status: r.status,
        sha256: r.sha256,
        signatures: sigs.filter((s) => s.document_id === r.id).map((s) => ({ step: s.step, role: s.role, signed_hash: s.signed_hash, signed_at: s.signed_at })),
      })),
    };
  }

  async function download(user, documentId, { file = 'main', step = null } = {}) {
    const doc = await repo.getDocument(documentId);
    if (!doc) throw err(404, 'Документ не найден');
    const order = await loadOrderFor(user, doc.order_id);
    let key = doc.storage_key;
    let expected = doc.sha256;
    let mime = doc.mime;
    if (file === 'pdf' || file === 'visualization') {
      const f = (Array.isArray(doc.meta?.files) ? doc.meta.files : []).find((x) => x.role === 'visualization');
      if (!f) { if (doc.mime !== 'application/pdf') throw err(404, 'У документа нет PDF-визуализации'); } else { key = f.key; expected = f.sha256; mime = f.mime; }
    } else if (file === 'sig' || file === 'title') {
      const sig = (await repo.listSignatures(order.id)).find((s) => s.document_id === doc.id && s.step === step);
      if (!sig) throw err(404, 'Подпись не найдена');
      if (file === 'sig') { key = sig.storage_key; expected = sig.payload?.sig_file?.sha256; mime = 'application/json'; } else {
        if (!sig.payload?.title_file) throw err(404, 'У шага нет отдельного XML-титула');
        key = sig.payload.title_file.key; expected = sig.payload.title_file.sha256; mime = 'application/xml';
      }
    }
    const chk = await checkFile(key, expected);
    if (!chk.ok) throw err(409, `Целостность нарушена: ${key}`, { integrity: [strip(chk)] });
    return { data: chk.data, mime, filename: `${order.number || order.id}_${key.split('/').pop()}`, sha256: chk.actual };
  }

  // ---------- целостность ----------
  async function collectFiles(order) {
    const rows = await repo.listDocuments(order.id);
    const sigs = await repo.listSignatures(order.id);
    const items = [];
    const used = new Set();
    for (const r of rows) {
      const base = r.status === 'superseded' ? 'documents/history' : r.kind === 'weigh_photo' ? 'photos' : 'documents';
      const name = (k) => {
        let pth = `${base}/${String(k || r.id).split('/').pop()}`;
        if (used.has(pth)) pth = `${base}/${r.id.slice(0, 8)}-${String(k || r.id).split('/').pop()}`;
        used.add(pth);
        return pth;
      };
      if (!r.storage_key || !r.sha256) continue;
      items.push({ path: name(r.storage_key), key: r.storage_key, expected: r.sha256, document_id: r.id, kind: r.kind, version: r.version, role: 'main' });
      for (const f of (Array.isArray(r.meta?.files) ? r.meta.files : [])) if (f?.key && f?.sha256) items.push({ path: name(f.key), key: f.key, expected: f.sha256, document_id: r.id, kind: r.kind, version: r.version, role: f.role });
      for (const s of sigs.filter((x) => x.document_id === r.id)) {
        const folder = r.status === 'superseded' ? 'signatures/history' : 'signatures';
        if (s.payload?.title_file) items.push({ path: `${base}/${s.payload.title_file.key.split('/').pop()}`, key: s.payload.title_file.key, expected: s.payload.title_file.sha256, document_id: r.id, kind: r.kind, version: r.version, step: s.step, role: 'title' });
        if (s.storage_key) items.push({ path: `${folder}/${s.storage_key.split('/').pop()}`, key: s.storage_key, expected: s.payload?.sig_file?.sha256, document_id: r.id, kind: r.kind, version: r.version, step: s.step, role: 'signature' });
      }
    }
    return { rows, sigs, items };
  }

  async function verifySignatures(order, rows, sigs) {
    const p = await partiesOf(order);
    const out = [];
    for (const s of sigs) {
      const doc = rows.find((r) => r.id === s.document_id);
      let ok = sha256Hex(s.message) === s.signed_hash;
      let msg = null;
      try { msg = JSON.parse(s.message); } catch { ok = false; }
      if (ok && msg && doc && msg.sha256 !== doc.sha256) ok = false;
      if (ok && typeof signer.verify === 'function' && signer.provider === 'mock') {
        const org = orgForRole(p, s.role);
        ok = await signer.verify({ digest: s.signed_hash, signature: s.signature, certificate: s.certificate, signer: { user_id: s.user_id, role: s.role, org: org ? { inn: org.inn, name: org.name } : null } });
      }
      out.push({ document_id: s.document_id, kind: doc?.kind, version: doc?.version, step: s.step, ok });
    }
    return out;
  }

  async function verify(user, orderId) {
    const order = await loadOrderFor(user, orderId, user?.role === 'observer' ? 'hashes' : 'read');
    const { rows, sigs, items } = await collectFiles(order);
    const checks = [];
    for (const it of items) {
      const c = await checkFile(it.key, it.expected);
      checks.push({ path: it.path, kind: it.kind, version: it.version, step: it.step || null, role: it.role, ok: c.ok, expected: c.expected, actual: c.actual, error: c.error || null });
    }
    const signatures = await verifySignatures(order, rows, sigs);
    const ok = checks.every((c) => c.ok) && signatures.every((s) => s.ok);
    return { order_id: order.id, ok, checked_files: checks.length, checked_signatures: signatures.length, files: checks, signatures, mismatches: checks.filter((c) => !c.ok) };
  }

  // ---------- пакет 115-ФЗ ----------
  async function buildPackage(user, orderId, { allowMismatch = false } = {}) {
    const order = await loadOrderFor(user, orderId, 'zip');
    const p = await partiesOf(order);
    const { rows, sigs, items } = await collectFiles(order);
    const now = clock.now();
    const entries = [];
    const files = [];
    const mismatches = [];
    for (const it of items) {
      const c = await checkFile(it.key, it.expected);
      if (!c.ok) { mismatches.push({ path: it.path, expected: c.expected, actual: c.actual, error: c.error || null }); if (!c.data) continue; }
      entries.push({ name: it.path, data: c.data, date: now });
      files.push({ path: it.path, sha256: c.actual, size: c.data.length, source: 'storage', stored_sha256: it.expected, document_id: it.document_id, kind: it.kind, version: it.version, step: it.step || null, role: it.role });
    }
    if (mismatches.length && !(allowMismatch && user.role === 'admin')) {
      throw err(409, 'Проверка целостности не пройдена: файлы в хранилище не совпадают с хэшами — пакет не сформирован', { mismatches });
    }
    // фото из телеметрии водителя (если объект доступен в том же хранилище)
    const telemetryRows = await sources.listTelemetry(order.id);
    const includedKeys = new Set(items.map((i) => i.key));
    for (const t of telemetryRows.filter((x) => x.type === 'photo' && x.storage_key && !includedKeys.has(x.storage_key))) {
      try {
        const data = await readFile(t.storage_key);
        const h = sha256Hex(data);
        const pth = `photos/telemetry/${t.storage_key.split('/').pop()}`;
        if (files.some((f) => f.path === pth)) continue;
        if (t.sha256 && t.sha256 !== h) mismatches.push({ path: pth, expected: t.sha256, actual: h });
        entries.push({ name: pth, data, date: now });
        files.push({ path: pth, sha256: h, size: data.length, source: 'telemetry', stored_sha256: t.sha256 || null, kind: 'telemetry_photo' });
      } catch { /* объекта нет в хранилище ЭДО — хэш остаётся в GPS-логе */ }
    }
    const events = normalizeTelemetry(telemetryRows);
    const generated = [
      { name: 'gps/track.csv', data: Buffer.from(telemetryCsv(events), 'utf8'), kind: 'gps_log' },
      { name: 'gps/track.geojson', data: Buffer.from(`${JSON.stringify(telemetryGeoJson(events, order), null, 2)}\n`, 'utf8'), kind: 'gps_log' },
      { name: 'kyc/kyc-extract.json', data: Buffer.from(`${JSON.stringify(buildKycStatement({ ...p, generatedAt: now }), null, 2)}\n`, 'utf8'), kind: 'kyc_extract' },
    ];
    for (const g of generated) {
      entries.push({ name: g.name, data: g.data, date: now });
      files.push({ path: g.name, sha256: sha256Hex(g.data), size: g.data.length, source: 'generated', kind: g.kind });
    }
    const manifest = {
      format: 'reyskontrol.115fz-package/1',
      hash_algorithm: 'SHA-256',
      generated_at: now.toISOString(),
      generated_by_role: user.role,
      order: {
        id: order.id, number: order.number, status: order.status, route: `${order.from_city} — ${order.to_city}`,
        freight_kop: Number(order.freight_kop), total_kop: Number(order.total_kop || 0) || null,
        loaded_at: iso(order.loaded_at), unloaded_at: iso(order.unloaded_at),
      },
      documents: rows.map((r) => ({
        document_id: r.id, kind: r.kind, title: r.title, version: r.version, status: r.status, sha256: r.sha256, provider: r.provider, provider_doc_id: r.provider_doc_id,
        signatures: sigs.filter((s) => s.document_id === r.id).map((s) => ({ step: s.step, role: s.role, signed_at: s.signed_at, signed_hash: s.signed_hash, algorithm: s.algorithm, certificate_serial: s.certificate?.serial || null, operator_status: s.operator_status })),
      })),
      files,
      integrity: { ok: mismatches.length === 0, checked: files.length, mismatches },
      gps_points: events.filter((e) => e.type === 'gps').length,
      signer: signer.describe(),
      operator: operator.describe(),
      note: 'Хэши файлов сверены с хранилищем при сборке. Проверка пакета: POST /api/edo/verify-zip или sha256sum по списку files.',
    };
    const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    entries.push({ name: 'manifest.json', data: manifestBuf, date: now });
    entries.push({ name: 'manifest.sha256', data: Buffer.from(`${sha256Hex(manifestBuf)}  manifest.json\n`, 'utf8'), date: now });
    entries.push({ name: 'README.txt', data: Buffer.from(readme(order, manifest), 'utf8'), date: now });
    const zip = createZip(entries, { date: now, comment: `ReysKontrol 115-FZ package, order ${order.id}` });
    return { zip, manifest, filename: `115-FZ_${String(order.number || order.id).replace(/[^\wА-Яа-яЁё-]/g, '_')}.zip` };
  }

  function readme(order, manifest) {
    return [
      `Пакет документов по рейсу № ${order.number} (${order.from_city} — ${order.to_city}) для целей 115-ФЗ`,
      `Сформирован: ${manifest.generated_at} (UTC)`,
      '',
      'Состав:',
      '  documents/          — актуальные версии: договор-заявка, ЭТрН (XML + PDF), УПД, счёт, отчёт агента',
      '  documents/history/  — заменённые версии (исправления)',
      '  signatures/         — подписи по шагам/титулам (*.sig.json: сообщение, хэш, сертификат)',
      '  photos/             — фото весовой',
      '  gps/                — GPS-лог рейса (CSV и GeoJSON), без персональных данных',
      '  kyc/                — выписка KYC контрагентов (обезличенная: без контактов и лишних ПДн)',
      '  manifest.json       — SHA-256 всех файлов, статусы и подписи документов',
      '',
      'Проверка: sha256sum каждого файла должен совпадать с manifest.json → files[].sha256;',
      'хэш manifest.json — в manifest.sha256. SHA-256 документов также записаны в реестр DLT.',
      manifest.signer?.provider === 'mock' ? 'ВНИМАНИЕ: подписи сформированы мок-провайдером (имитация УКЭП), юридической силы не имеют.' : '',
      '',
    ].join('\n');
  }

  /** Проверка ZIP-пакета (загруженного обратно): хэши файлов против manifest.json и против реестра документов. */
  async function verifyZip(user, buffer) {
    if (!user) throw err(401, 'Требуется вход');
    let entries;
    try { entries = readZip(buffer); } catch (e) { return { ok: false, error: e.message }; }
    const byName = new Map(entries.map((e) => [e.name, e.data]));
    const mBuf = byName.get('manifest.json');
    if (!mBuf) return { ok: false, error: 'В архиве нет manifest.json' };
    let manifest;
    try { manifest = JSON.parse(mBuf.toString('utf8')); } catch { return { ok: false, error: 'manifest.json повреждён' }; }
    const problems = [];
    const shaLine = byName.get('manifest.sha256')?.toString('utf8').split(/\s+/)[0];
    if (shaLine && shaLine !== sha256Hex(mBuf)) problems.push({ path: 'manifest.json', problem: 'хэш manifest.json не совпадает с manifest.sha256' });
    for (const f of manifest.files || []) {
      const data = byName.get(f.path);
      if (!data) { problems.push({ path: f.path, problem: 'файл отсутствует в архиве' }); continue; }
      const h = sha256Hex(data);
      if (h !== f.sha256) problems.push({ path: f.path, problem: 'SHA-256 не совпадает с manifest', expected: f.sha256, actual: h });
    }
    const listed = new Set([...(manifest.files || []).map((f) => f.path), 'manifest.json', 'manifest.sha256', 'README.txt']);
    for (const name of byName.keys()) if (!listed.has(name)) problems.push({ path: name, problem: 'файл не указан в manifest' });
    // сверка с реестром документов (если рейс доступен пользователю)
    let registry = null;
    const orderId = manifest.order?.id;
    if (orderId) {
      try {
        const order = await loadOrderFor(user, orderId, 'hashes');
        const rows = await repo.listDocuments(order.id);
        const known = new Map(rows.map((r) => [r.id, r.sha256]));
        const diff = (manifest.documents || []).filter((d) => known.has(d.document_id) && known.get(d.document_id) !== d.sha256).map((d) => ({ document_id: d.document_id, kind: d.kind, version: d.version }));
        const unknown = (manifest.documents || []).filter((d) => !known.has(d.document_id)).map((d) => ({ document_id: d.document_id, kind: d.kind }));
        registry = { checked: true, ok: !diff.length && !unknown.length, mismatched: diff, unknown };
        if (diff.length || unknown.length) problems.push({ path: 'manifest.json', problem: 'хэши документов не совпадают с реестром платформы', details: { mismatched: diff, unknown } });
      } catch (e) {
        registry = { checked: false, reason: e.message };
      }
    }
    return { ok: problems.length === 0, order_id: orderId || null, files: (manifest.files || []).length, problems, registry };
  }

  // ---------- оператор: статус, сбой, fallback ----------
  async function operatorState() {
    const st = await repo.getKv('operator_outage');
    const since = st?.since ? new Date(st.since) : null;
    const hours = since ? (clock.now() - since) / 3600e3 : 0;
    return { ...operator.describe(), outage_since: since ? since.toISOString() : null, outage_hours: Math.round(hours * 100) / 100, fallback_recommended: hours >= outageHours, fallback_threshold_hours: outageHours };
  }

  async function setMockOutage(user, on) {
    if (user?.role !== 'admin') throw err(403, 'Только админ');
    if (typeof operator.setOutage !== 'function') throw err(409, 'Имитация сбоя доступна только для мок-оператора');
    operator.setOutage(!!on, clock.now());
    if (on) await repo.setKv('operator_outage', { since: clock.now().toISOString(), provider: operator.provider, simulated: true });
    else await clearOutage();
    return operatorState();
  }

  /** Повторная отправка отложенных (pending) операций оператору */
  async function retryPending(user, orderId) {
    const order = await loadOrderFor(user, orderId);
    const rows = (await repo.listDocuments(order.id)).filter((r) => OPERATOR_KINDS.has(r.kind) && r.status !== 'superseded' && !r.meta?.fallback);
    const sigs = await repo.listSignatures(order.id);
    const results = [];
    for (let doc of rows) {
      if (!doc.provider_doc_id) {
        const data = await readFile(doc.storage_key);
        const r = await operatorCall(doc, 'retry', () => operator.createDocument({ orderId: order.id, kind: doc.kind, version: doc.version, fileId: doc.meta?.file_id, sha256: doc.sha256, content: data }));
        if (!r.ok) { results.push({ document_id: doc.id, ok: false, error: r.error }); continue; }
        doc = await repo.updateDocument(doc.id, { provider_doc_id: r.provider_doc_id, meta: { ...doc.meta, operator: { ...(doc.meta?.operator || {}), status: r.status, pending_create: false, receipts: [...(doc.meta?.operator?.receipts || []), ...(r.receipts || [])] } } });
      }
      const pending = doc.meta?.operator?.pending_titles || [];
      const own = sigs.filter((s) => s.document_id === doc.id).sort((a, b) => stepsOf(doc.kind).findIndex((x) => x.code === a.step) - stepsOf(doc.kind).findIndex((x) => x.code === b.step));
      const toSend = own.filter((s) => s.operator_status !== 'delivered' && (pending.includes(s.step) || s.operator_status === 'pending'));
      const delivered = own.filter((s) => s.operator_status === 'delivered').map((s) => s.step);
      let left = [...pending];
      let receipts = [];
      for (const s of toSend) {
        const r = await operatorCall(doc, 'retry', () => operator.sendTitle({ providerDocId: doc.provider_doc_id, kind: doc.kind, step: s.step, sha256: doc.sha256, signedHash: s.signed_hash, signature: s.signature, knownSteps: delivered }));
        if (!r.ok) break;
        delivered.push(s.step);
        left = left.filter((x) => x !== s.step);
        receipts = receipts.concat(r.receipts || []);
        s.operator_status = 'delivered';
      }
      doc = await repo.updateDocument(doc.id, { meta: { ...doc.meta, operator: { ...(doc.meta?.operator || {}), pending_titles: left, receipts: [...(doc.meta?.operator?.receipts || []), ...receipts] } } });
      results.push({ document_id: doc.id, ok: left.length === 0, pending_titles: left });
    }
    return { order_id: order.id, results, operator: await operatorState() };
  }

  /** Ручной fallback админа при сбое ЭПД > N ч: документы рейса ведутся вне оператора (бумага/скан + подписи в системе). */
  async function fallback(user, orderId, { reason } = {}) {
    if (user?.role !== 'admin') throw err(403, 'Ручной fallback запускает админ / арбитр');
    const order = await loadOrderFor(user, orderId);
    const st = await operatorState();
    if (!st.fallback_recommended) throw err(409, st.outage_since ? `Сбой оператора длится ${st.outage_hours} ч — ручной режим доступен после ${outageHours} ч` : 'Оператор ИС ЭПД работает — ручной режим не нужен');
    const at = clock.now().toISOString();
    const rows = (await repo.listDocuments(order.id)).filter((r) => OPERATOR_KINDS.has(r.kind) && r.status !== 'superseded');
    for (const r of rows) await repo.updateDocument(r.id, { meta: { ...r.meta, fallback: { at, reason: reason || 'Сбой оператора ИС ЭПД', outage_hours: st.outage_hours } } });
    await emit('fallback.triggered', { order_id: order.id, orderId: order.id, source: 'edo', scope: 'order', reason: reason || 'Сбой оператора ИС ЭПД', outage_since: st.outage_since, outage_hours: st.outage_hours, at });
    return { order_id: order.id, documents: rows.length, operator: st };
  }

  async function emit(type, payload) {
    if (!events) return;
    try { await events.emit(type, payload); } catch (e) { log?.error?.(`edo: emit ${type} failed`, e); }
  }

  /** Реакция на смену статуса рейса: автоформирование документов */
  async function onOrderStatus(payload = {}) {
    const orderId = payload.order_id || payload.orderId || payload.order?.id;
    const to = payload.to || payload.status || payload.order?.status;
    if (!orderId || !to) return null;
    const order = await sources.getOrder(orderId);
    if (!order || !order.carrier_org_id) return null;
    const kinds = to === 'assigned' ? ['contract', 'etrn'] : UNLOADED_STATUSES.has(to) ? ['contract', 'etrn', 'upd', 'invoice', 'agent_report'] : null;
    if (!kinds) return null;
    return generateFor({ ...order, status: to }, { kinds, user: null });
  }

  /** Хэши документов рейса без проверки пользователя — для других модулей (dlt/payments) через adapters.get('edo') */
  async function listHashes(orderId) {
    const rows = await repo.listDocuments(orderId);
    const sigs = await repo.listSignatures(orderId);
    return rows.filter((r) => r.sha256).map((r) => ({ document_id: r.id, kind: r.kind, doc_type: DLT_DOC_TYPE[r.kind] || null, version: r.version, status: r.status, sha256: r.sha256, signed_steps: sigs.filter((s) => s.document_id === r.id).map((s) => s.step) }));
  }

  return {
    listHashes, card, hashes, generate, generateFor, sign, reject, correct, uploadPhoto, download, verify, buildPackage, verifyZip,
    operatorState, setMockOutage, retryPending, fallback, onOrderStatus,
    describe: () => ({ storage: storage.describe?.() || { driver: storage.driver }, signer: signer.describe(), operator: operator.describe(), repo: repo.kind, sources: sources.kind }),
    _internal: { createVersion, roleLabel },
  };
}
