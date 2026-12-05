// Хранилище фото СТС. По умолчанию — адаптер ядра ctx.adapters.get('storage') (локальное S3-совместимое,
// интерфейс putObject/getObject). Боевой режим: STORAGE_DRIVER=s3 + S3_ENDPOINT/S3_BUCKET/S3_ACCESS_KEY/S3_SECRET_KEY —
// модуль пишет СТС напрямую в бакет (MinIO локально, Yandex Object Storage / Selectel в РФ), подпись AWS SigV4 без SDK.
import crypto from 'node:crypto';

const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

const safeKey = (key) => {
  const k = String(key);
  if (!/^[a-zA-Z0-9/_.-]+$/.test(k) || k.includes('..') || k.startsWith('/')) throw new Error('Недопустимый ключ объекта');
  return k;
};

/** Подпись запроса AWS Signature V4 (path-style URL: endpoint/bucket/key). Экспортирована для тестов. */
export function signS3({ method, endpoint, bucket, key, region, accessKey, secretKey, body = Buffer.alloc(0), contentType, now = new Date() }) {
  const url = new URL(`${endpoint.replace(/\/$/, '')}/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const payloadHash = sha(body);
  const headers = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  if (contentType) headers['content-type'] = contentType;
  const names = Object.keys(headers).sort();
  const canonical = [method, url.pathname, '', names.map((n) => `${n}:${headers[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha(canonical)].join('\n');
  const kSig = hmac(hmac(hmac(hmac('AWS4' + secretKey, date), region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSig).update(toSign).digest('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  delete headers.host;
  return { url: url.toString(), headers };
}

/** S3-клиент с интерфейсом адаптера ядра: putObject({key, body, contentType}) / getObject(key). */
export function createS3Storage({ endpoint, bucket, region = 'ru-central1', accessKey, secretKey, fetchImpl = fetch, timeoutMs = 15000 }) {
  if (!endpoint || !bucket || !accessKey || !secretKey) throw new Error('S3: нужны S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY');
  const base = { endpoint, bucket, region, accessKey, secretKey };
  return {
    driver: 's3',
    bucket,
    async putObject({ key, body, contentType = 'application/octet-stream' }) {
      const k = safeKey(key);
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      const { url, headers } = signS3({ ...base, method: 'PUT', key: k, body: buf, contentType });
      const res = await fetchImpl(url, { method: 'PUT', headers, body: buf, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`S3 PUT HTTP ${res.status}`);
      return { bucket, key: k, size: buf.length, sha256: sha(buf), contentType };
    },
    async getObject(key) {
      const k = safeKey(key);
      const { url, headers } = signS3({ ...base, method: 'GET', key: k });
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 404) throw Object.assign(new Error(`Объект не найден: ${k}`), { statusCode: 404 });
      if (!res.ok) throw new Error(`S3 GET HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      return { body: buf, contentType: res.headers.get('content-type') || 'application/octet-stream', sha256: sha(buf) };
    },
  };
}
