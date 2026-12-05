// Оператор ИС ЭПД — боевой каркас (HTTP). EDO_OPERATOR=kontur | sbis.
//   Контур.Логистика: EDO_KONTUR_URL, EDO_KONTUR_TOKEN (API-ключ), EDO_KONTUR_ORG_ID
//   СБИС ЭПД:         EDO_SBIS_URL, EDO_SBIS_TOKEN, EDO_SBIS_ORG_ID
// Пути запросов обобщённые и вынесены в EDO_OPERATOR_PATHS (JSON) — их нужно сверить с документацией
// оператора при подключении. НЕ проверено на живом API: реальный обмен идёт XML-титулами с
// открепленной CAdES-подписью, оператор возвращает идентификаторы документооборота и квитанции.
import { OperatorUnavailableError } from './operator-mock.mjs';

const DEFAULT_PATHS = {
  create: '/v1/organizations/{org}/documents',
  title: '/v1/organizations/{org}/documents/{id}/titles/{step}',
  reject: '/v1/organizations/{org}/documents/{id}/rejections',
  status: '/v1/organizations/{org}/documents/{id}',
  health: '/v1/health',
};

export function createHttpOperator({ provider, baseUrl, token, orgId, paths = {}, fetchImpl = globalThis.fetch, clock = { now: () => new Date() } }) {
  if (!baseUrl || !token) throw new Error(`EDO_OPERATOR=${provider}: нужны URL и токен оператора`);
  const p = { ...DEFAULT_PATHS, ...paths };
  const label = provider === 'sbis' ? 'СБИС ЭПД' : 'Контур.Логистика';
  let outageSince = null;
  const url = (tpl, vars = {}) => baseUrl.replace(/\/$/, '') + tpl.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(vars[k] ?? (k === 'org' ? orgId : '')));

  async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      outageSince = outageSince || clock.now();
      throw new OperatorUnavailableError(label, outageSince);
    }
    if (res.status >= 500) {
      outageSince = outageSince || clock.now();
      throw new OperatorUnavailableError(label, outageSince);
    }
    outageSince = null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`${label}: HTTP ${res.status} ${data.message || ''}`.trim()), { statusCode: res.status === 409 ? 409 : 502 });
    return data;
  }

  const receipts = (data) => (Array.isArray(data.receipts) ? data.receipts : []).map((r) => ({ code: r.code || r.type, text: r.text || r.description || '', at: r.at || r.date || clock.now().toISOString(), operator: label }));

  return {
    provider,
    mode: 'live',
    label,
    describe: () => ({ provider, mode: 'live', label, base_url: new URL(baseUrl).origin, outage_since: outageSince?.toISOString() || null }),
    async health() {
      try { await call('GET', url(p.health)); return { ok: true, provider, mode: 'live', label, outage_since: null }; } catch { return { ok: false, provider, mode: 'live', label, outage_since: outageSince?.toISOString() || null }; }
    },
    async createDocument({ orderId, kind, version, fileId, sha256, content }) {
      const data = await call('POST', url(p.create), { external_id: `${orderId}:${kind}:v${version}`, kind, file_id: fileId, sha256, content_base64: content ? Buffer.from(content).toString('base64') : undefined });
      return { provider_doc_id: data.id || data.document_id, status: data.status || 'registered', receipts: receipts(data) };
    },
    async sendTitle({ providerDocId, step, sha256, signedHash, signature, titleContent }) {
      const data = await call('POST', url(p.title, { id: providerDocId, step }), { sha256, signed_hash: signedHash, signature, content_base64: titleContent ? Buffer.from(titleContent).toString('base64') : undefined });
      return { status: data.status || `title_${step}`, receipts: receipts(data) };
    },
    async reject({ providerDocId, step, reason }) {
      const data = await call('POST', url(p.reject, { id: providerDocId }), { step, reason });
      return { status: data.status || 'rejected', receipts: receipts(data) };
    },
    async getStatus(providerDocId) {
      const data = await call('GET', url(p.status, { id: providerDocId }));
      return { status: data.status, steps: data.steps || [], receipts: receipts(data) };
    },
  };
}
