// HTTP-клиент для сценария в Node: токены ролей, JSON/бинарные ответы, ошибки со .status.
export function createHttp(base) {
  const tokens = {};
  async function http(method, path, body, role, headers = {}) {
    const h = { ...headers };
    if (role && tokens[role]) h.Authorization = `Bearer ${tokens[role]}`;
    let payload;
    if (body !== undefined && body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + path, { method, headers: h, body: payload });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json().catch(() => ({})) : Buffer.from(await res.arrayBuffer());
    if (!res.ok) throw Object.assign(new Error((data && data.error) || `HTTP ${res.status}`), { status: res.status, data, headers: res.headers });
    if (data && typeof data === 'object' && !Buffer.isBuffer(data)) Object.defineProperty(data, '__headers', { value: res.headers, enumerable: false });
    return data;
  }
  async function loginAs(role, userId) {
    const r = await http('POST', '/api/auth/demo-login', userId ? { userId } : { role });
    tokens[role] = r.token;
    return r.user;
  }
  return { http, loginAs, tokens };
}
