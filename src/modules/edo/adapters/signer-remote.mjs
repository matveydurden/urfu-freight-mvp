// SignerAdapter (боевой каркас): удалённый сервис подписи УКЭП (КриптоПро DSS / облачная подпись оператора ЭДО).
// Включается EDO_SIGNER=remote. Переменные: EDO_SIGNER_URL, EDO_SIGNER_TOKEN.
// Контракт запроса — обобщённый: POST {url}/sign {digest, digest_alg, signer} -> {signature, certificate}.
// НЕ проверено на живом API: под конкретный сервис (DSS REST API, Контур.Подпись) нужна сверка полей.
export function createRemoteSigner({ url, token, fetchImpl = globalThis.fetch }) {
  if (!url || !token) throw new Error('EDO_SIGNER=remote: нужны EDO_SIGNER_URL и EDO_SIGNER_TOKEN');
  const call = async (path, body) => {
    const res = await fetchImpl(`${url.replace(/\/$/, '')}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw Object.assign(new Error(`Сервис подписи: HTTP ${res.status}`), { statusCode: 502 });
    return res.json();
  };
  return {
    provider: 'remote',
    qualified: true,
    describe: () => ({ provider: 'remote', qualified: true, url: new URL(url).origin }),
    async sign({ digest, signer }) {
      const r = await call('/sign', { digest, digest_alg: 'SHA-256', signer: { user_id: signer?.user_id, inn: signer?.org?.inn, role: signer?.role } });
      return { algorithm: r.algorithm || 'GOST3410-2012-256/CAdES-BES', signature: r.signature, certificate: r.certificate || {} };
    },
    async verify({ digest, signature, certificate }) {
      const r = await call('/verify', { digest, signature, certificate });
      return !!r.valid;
    },
  };
}
