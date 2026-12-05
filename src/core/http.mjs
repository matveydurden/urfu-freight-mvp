// Минимальный роутер без фреймворка: registry маршрутов, параметры :id, проверка ролей, ответы JSON/файл.
// Хендлер: async (rq) => объект (200 JSON) | reply(...) | binary(...). Ошибки — throw httpError(code, msg).
import fs from 'node:fs';
import path from 'node:path';

export class HttpError extends Error {
  constructor(statusCode, message, extra) {
    super(message);
    this.statusCode = statusCode;
    if (extra) this.extra = extra;
  }
}
export const httpError = (code, message, extra) => new HttpError(code, message, extra);

const REPLY = Symbol('reply');
/** Явный ответ: reply(201, {...}, {'X-Header': '1'}) */
export const reply = (status, body, headers = {}) => ({ [REPLY]: true, status, body, headers });
/** Бинарный ответ/файл: binary(buffer, { type, filename, status }) */
export const binary = (buffer, { type = 'application/octet-stream', filename, status = 200, headers = {} } = {}) => ({
  [REPLY]: true,
  status,
  raw: buffer,
  headers: {
    'Content-Type': type,
    ...(filename ? { 'Content-Disposition': `attachment; filename="${encodeURIComponent(filename).replace(/%20/g, ' ')}"; filename*=UTF-8''${encodeURIComponent(filename)}` } : {}),
    ...headers,
  },
});

export function sendJson(res, status, payload, headers = {}) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(payload));
}

function compile(pattern) {
  const keys = [];
  const re = pattern.replace(/\/:([A-Za-z_]+)/g, (_, k) => { keys.push(k); return '/([^/]+)'; });
  return { re: new RegExp(`^${re}/?$`), keys };
}

export function createRouter() {
  const routes = [];
  return {
    routes,
    /**
     * router.add(method, path, options, handler)
     * options: { roles?: ['customer','carrier','admin','observer'], public?: true, demoOnly?: true, rawBody?: true, maxBody?: bytes }
     * Без roles и без public — нужен любой вошедший пользователь.
     */
    add(method, pattern, options, handler) {
      if (typeof options === 'function') { handler = options; options = {}; }
      const { re, keys } = compile(pattern);
      const dup = routes.find((r) => r.method === method.toUpperCase() && r.pattern === pattern);
      if (dup) throw new Error(`Маршрут уже зарегистрирован: ${method} ${pattern}`);
      routes.push({ method: method.toUpperCase(), pattern, re, keys, options: options || {}, handler });
    },
    match(method, pathname) {
      let pathMatched = false;
      for (const r of routes) {
        const m = pathname.match(r.re);
        if (!m) continue;
        pathMatched = true;
        if (r.method !== method && !(method === 'HEAD' && r.method === 'GET')) continue;
        const params = {};
        r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
        return { route: r, params };
      }
      return pathMatched ? { methodNotAllowed: true } : null;
    },
  };
}

export function readBody(req, limit = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > limit) { reject(httpError(413, `Размер запроса превышает ${Math.round(limit / 1048576)} МБ`)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function isReply(x) { return x && x[REPLY]; }

export function writeReply(res, out) {
  if (res.headersSent || res.writableEnded) return;
  if (out === undefined) return sendJson(res, 204, {});
  if (isReply(out)) {
    if (out.raw !== undefined) {
      res.writeHead(out.status, { 'Cache-Control': 'no-store', 'Content-Length': out.raw.length, ...out.headers });
      res.end(out.raw);
      return;
    }
    return sendJson(res, out.status, out.body ?? {}, out.headers);
  }
  return sendJson(res, 200, out);
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
};

export function serveStatic(req, res, publicDir, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const full = path.normalize(path.join(publicDir, rel));
  if (!full.startsWith(publicDir)) { res.writeHead(403); res.end('Forbidden'); return; }
  let file = full;
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (fs.existsSync(path.join(full, 'index.html'))) {
      res.writeHead(301, { Location: pathname.replace(/\/?$/, '/') }); res.end(); return;
    }
    // SPA-фолбэк: для путей без расширения отдаём index.html раздела (/driver/... -> /driver/index.html)
    if (path.extname(full)) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Не найдено'); return; }
    const section = rel.split('/').filter(Boolean)[0];
    const sectionIndex = section && path.join(publicDir, section, 'index.html');
    file = sectionIndex && fs.existsSync(sectionIndex) ? sectionIndex : path.join(publicDir, 'index.html');
  }
  const ext = path.extname(file);
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
  if (path.basename(file) === 'sw.js') headers['Service-Worker-Allowed'] = '/' + (rel.split('/').filter(Boolean)[0] || '') ;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(file).pipe(res);
}
