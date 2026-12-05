// SignerAdapter (мок УКЭП): детерминированная подпись HMAC-SHA256 над SHA-256 подписываемого сообщения.
// Ключ подписанта выводится из секрета (EDO_SIGNER_SECRET) и пары ИНН+пользователь, «сертификат» —
// детерминированные метаданные. Это ИМИТАЦИЯ: юридической силы нет, издатель помечен как тестовый.
//
// Интерфейс SignerAdapter:
//   sign({ digest, signer }) -> { algorithm, signature, certificate }
//   verify({ digest, signature, certificate, signer }) -> boolean
//   describe() -> { provider, qualified }
import crypto from 'node:crypto';

const DEV_SECRET = 'reyskontrol-edo-dev-signer-secret';

export function createMockSigner({ secret } = {}) {
  const master = secret || DEV_SECRET;
  const keyOf = (signer) => crypto.createHmac('sha256', master).update(`key:${signer?.org?.inn || '-'}:${signer?.user_id || '-'}:${signer?.role || '-'}`).digest();

  function certificate(signer) {
    const seed = `${signer?.org?.inn || '-'}:${signer?.user_id || '-'}:${signer?.role || '-'}`;
    const h = crypto.createHash('sha256').update(`cert:${seed}`).digest('hex');
    const name = signer?.org?.name || 'Подписант';
    const person = signer?.person || '';
    return {
      mock: true,
      serial: h.slice(0, 32).toUpperCase(),
      thumbprint: h.slice(24, 64).toUpperCase(),
      subject: `CN=${person || name}, O=${name}, ИНН=${signer?.org?.inn || '—'}`,
      subject_short: person ? `${person} (${name})` : name,
      issuer: 'CN=Тестовый УЦ РейсКонтроль — МОК, НЕ КВАЛИФИЦИРОВАННЫЙ',
      algorithm: 'ГОСТ Р 34.10-2012 (256) — имитация через HMAC-SHA256',
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_to: '2027-12-31T23:59:59.000Z',
    };
  }

  return {
    provider: 'mock',
    qualified: false,
    describe: () => ({ provider: 'mock', qualified: false, note: 'Имитация УКЭП: HMAC-SHA256, детерминированно' }),
    async sign({ digest, signer }) {
      if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('Подписывается SHA-256 (hex)');
      const signature = crypto.createHmac('sha256', keyOf(signer)).update(digest).digest('base64');
      return { algorithm: 'MOCK-HMAC-SHA256', signature, certificate: certificate(signer) };
    },
    async verify({ digest, signature, certificate: cert, signer }) {
      if (!signer || !cert) return false;
      const expect = crypto.createHmac('sha256', keyOf(signer)).update(digest).digest('base64');
      const a = Buffer.from(expect);
      const b = Buffer.from(String(signature));
      return a.length === b.length && crypto.timingSafeEqual(a, b) && cert.serial === certificate(signer).serial;
    },
  };
}
