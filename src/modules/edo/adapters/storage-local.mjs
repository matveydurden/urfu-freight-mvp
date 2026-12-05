// StorageAdapter: локальная ФС (разработка). Интерфейс совпадает с S3-адаптером и с хранилищем ядра:
// putObject({key, body, contentType, metadata}) / getObject(key) / headObject(key) / deleteObject(key) / listObjects(prefix).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function createLocalStorage({ dir, bucket = 'reisk-docs' }) {
  const base = path.resolve(dir, bucket);
  const fileOf = (key) => {
    const p = path.normalize(path.join(base, key));
    if (!p.startsWith(base + path.sep)) throw new Error('Недопустимый ключ объекта');
    return p;
  };
  return {
    driver: 'local',
    bucket,
    describe: () => ({ driver: 'local', bucket, dir: base }),
    async putObject({ key, body, contentType = 'application/octet-stream', metadata = {} }) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      const f = fileOf(key);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const tmp = `${f}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, f);
      const meta = { contentType, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), metadata };
      fs.writeFileSync(`${f}.meta.json`, JSON.stringify(meta));
      return { bucket, key, ...meta };
    },
    async getObject(key) {
      const f = fileOf(key);
      if (!fs.existsSync(f)) throw Object.assign(new Error(`Объект не найден: ${key}`), { statusCode: 404 });
      const meta = fs.existsSync(`${f}.meta.json`) ? JSON.parse(fs.readFileSync(`${f}.meta.json`, 'utf8')) : {};
      return { ...meta, body: fs.readFileSync(f) };
    },
    async headObject(key) {
      const f = fileOf(key);
      if (!fs.existsSync(f)) return null;
      return fs.existsSync(`${f}.meta.json`) ? JSON.parse(fs.readFileSync(`${f}.meta.json`, 'utf8')) : { size: fs.statSync(f).size };
    },
    async deleteObject(key) {
      const f = fileOf(key);
      fs.rmSync(f, { force: true });
      fs.rmSync(`${f}.meta.json`, { force: true });
    },
    async listObjects(prefix = '') {
      const out = [];
      const walk = (d) => {
        if (!fs.existsSync(d)) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (!e.name.endsWith('.meta.json') && !e.name.endsWith('.tmp')) out.push(path.relative(base, p).split(path.sep).join('/'));
        }
      };
      walk(base);
      return out.filter((k) => k.startsWith(prefix)).sort();
    },
  };
}

/** In-memory вариант для тестов */
export function createMemoryStorage({ bucket = 'mem' } = {}) {
  const map = new Map();
  return {
    driver: 'memory',
    bucket,
    describe: () => ({ driver: 'memory', bucket }),
    _map: map,
    async putObject({ key, body, contentType = 'application/octet-stream', metadata = {} }) {
      const buf = Buffer.from(Buffer.isBuffer(body) ? body : Buffer.from(body));
      const meta = { contentType, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), metadata };
      map.set(key, { body: buf, meta });
      return { bucket, key, ...meta };
    },
    async getObject(key) {
      const o = map.get(key);
      if (!o) throw Object.assign(new Error(`Объект не найден: ${key}`), { statusCode: 404 });
      return { ...o.meta, body: Buffer.from(o.body) };
    },
    async headObject(key) { return map.get(key)?.meta || null; },
    async deleteObject(key) { map.delete(key); },
    async listObjects(prefix = '') { return [...map.keys()].filter((k) => k.startsWith(prefix)).sort(); },
  };
}
