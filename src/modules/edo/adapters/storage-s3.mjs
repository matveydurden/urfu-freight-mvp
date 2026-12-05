// StorageAdapter: S3 API (Yandex Object Storage / Selectel / MinIO) на чистом Node — AWS Signature V4 + fetch.
// Включается EDO_STORAGE=s3 (или STORAGE_DRIVER=s3 ядра). Переменные: S3_ENDPOINT, S3_REGION, S3_BUCKET,
// S3_ACCESS_KEY, S3_SECRET_KEY, S3_FORCE_PATH_STYLE (по умолчанию 1).
//   Yandex Cloud: S3_ENDPOINT=https://storage.yandexcloud.net  S3_REGION=ru-central1
//   Selectel:     S3_ENDPOINT=https://s3.ru-1.storage.selcloud.ru  S3_REGION=ru-1
// Не проверено на живом бакете в рамках MVP (подпись сверена с тестовым вектором AWS в tests/edo).
import crypto from 'node:crypto';

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const hash = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** RFC 3986 кодирование сегмента пути (как требует SigV4 для S3) */
export function encodeKey(key) {
  return String(key).split('/').map((seg) => encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');
}

/**
 * Подпись запроса AWS SigV4.
 * @returns {{authorization, amzDate, signature, canonicalRequest, stringToSign}}
 */
export function signV4({ method, host, path, query = {}, headers = {}, payloadHash, accessKey, secretKey, region, service = 's3', date = new Date() }) {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const h = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  const names = Object.keys(h).sort();
  const canonicalHeaders = names.map((k) => `${k}:${h[k]}\n`).join('');
  const signedHeaders = names.join(';');
  const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const canonicalQuery = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k] ?? '')}`).join('&');
  const canonicalRequest = [method, path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, hash(canonicalRequest)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, day), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    amzDate,
    signature,
    headers: h,
    canonicalRequest,
    stringToSign,
  };
}

export function createS3Storage({ endpoint, region = 'ru-central1', bucket, accessKey, secretKey, forcePathStyle = true, fetchImpl = globalThis.fetch }) {
  if (!endpoint || !bucket || !accessKey || !secretKey) throw new Error('S3: нужны S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY');
  const ep = new URL(endpoint);

  async function request(method, key, { body = null, headers = {}, query = {} } = {}) {
    const host = forcePathStyle ? ep.host : `${bucket}.${ep.host}`;
    const path = forcePathStyle ? `/${bucket}/${encodeKey(key)}` : `/${encodeKey(key)}`;
    const payload = body ? (Buffer.isBuffer(body) ? body : Buffer.from(body)) : Buffer.alloc(0);
    const payloadHash = hash(payload);
    const s = signV4({ method, host, path, query, headers, payloadHash, accessKey, secretKey, region });
    const qs = new URLSearchParams(query).toString();
    const res = await fetchImpl(`${ep.protocol}//${host}${path}${qs ? `?${qs}` : ''}`, {
      method,
      headers: { ...s.headers, authorization: s.authorization },
      body: method === 'PUT' ? payload : undefined,
    });
    return res;
  }

  return {
    driver: 's3',
    bucket,
    describe: () => ({ driver: 's3', bucket, endpoint: ep.origin, region }),
    async putObject({ key, body, contentType = 'application/octet-stream', metadata = {} }) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      const headers = { 'content-type': contentType };
      for (const [k, v] of Object.entries(metadata)) headers[`x-amz-meta-${k.toLowerCase()}`] = String(v);
      const res = await request('PUT', key, { body: buf, headers });
      if (!res.ok) throw Object.assign(new Error(`S3 PUT ${key}: HTTP ${res.status}`), { statusCode: 502 });
      return { bucket, key, contentType, size: buf.length, sha256: hash(buf), etag: res.headers.get('etag'), metadata };
    },
    async getObject(key) {
      const res = await request('GET', key);
      if (res.status === 404) throw Object.assign(new Error(`Объект не найден: ${key}`), { statusCode: 404 });
      if (!res.ok) throw Object.assign(new Error(`S3 GET ${key}: HTTP ${res.status}`), { statusCode: 502 });
      const body = Buffer.from(await res.arrayBuffer());
      return { body, contentType: res.headers.get('content-type'), size: body.length, sha256: hash(body) };
    },
    async headObject(key) {
      const res = await request('HEAD', key);
      if (res.status === 404) return null;
      if (!res.ok) throw Object.assign(new Error(`S3 HEAD ${key}: HTTP ${res.status}`), { statusCode: 502 });
      return { size: Number(res.headers.get('content-length')), contentType: res.headers.get('content-type'), etag: res.headers.get('etag') };
    },
    async deleteObject(key) {
      const res = await request('DELETE', key);
      if (!res.ok && res.status !== 404) throw Object.assign(new Error(`S3 DELETE ${key}: HTTP ${res.status}`), { statusCode: 502 });
    },
    async listObjects(prefix = '') {
      const host = forcePathStyle ? ep.host : `${bucket}.${ep.host}`;
      const path = forcePathStyle ? `/${bucket}` : '/';
      const query = { 'list-type': '2', prefix };
      const s = signV4({ method: 'GET', host, path, query, payloadHash: hash(''), accessKey, secretKey, region });
      const res = await fetchImpl(`${ep.protocol}//${host}${path}?${new URLSearchParams(query)}`, { headers: { ...s.headers, authorization: s.authorization } });
      if (!res.ok) throw Object.assign(new Error(`S3 LIST: HTTP ${res.status}`), { statusCode: 502 });
      const xml = await res.text();
      return [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1].replace(/&amp;/g, '&')).sort();
    },
  };
}
