// Фабрики адаптеров модуля ЭДО: оператор ИС ЭПД, подпись УКЭП, хранилище. Мок — по умолчанию.
import { createMockOperator } from './operator-mock.mjs';
import { createHttpOperator } from './operator-http.mjs';
import { createMockSigner } from './signer-mock.mjs';
import { createRemoteSigner } from './signer-remote.mjs';
import { createStorage } from './storage.mjs';

export function createOperator({ config = {}, clock } = {}) {
  const env = config.raw || process.env;
  const kind = env.EDO_OPERATOR || 'mock';
  if (kind === 'kontur' || kind === 'sbis') {
    const P = kind.toUpperCase();
    let paths = {};
    try { paths = env.EDO_OPERATOR_PATHS ? JSON.parse(env.EDO_OPERATOR_PATHS) : {}; } catch { paths = {}; }
    return createHttpOperator({ provider: kind, baseUrl: env[`EDO_${P}_URL`], token: env[`EDO_${P}_TOKEN`], orgId: env[`EDO_${P}_ORG_ID`], paths, clock });
  }
  return createMockOperator({ provider: env.EDO_MOCK_PROVIDER || 'kontur', clock });
}

export function createSigner({ config = {} } = {}) {
  const env = config.raw || process.env;
  if (env.EDO_SIGNER === 'remote') return createRemoteSigner({ url: env.EDO_SIGNER_URL, token: env.EDO_SIGNER_TOKEN });
  return createMockSigner({ secret: env.EDO_SIGNER_SECRET });
}

export { createStorage };
