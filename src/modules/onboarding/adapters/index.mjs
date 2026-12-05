// Выбор адаптеров по env (ctx.config.raw). По умолчанию — моки: работают офлайн, без ключей.
import { createMockInnProvider } from './inn-mock.mjs';
import { createDadataProvider } from './dadata.mjs';
import { createKonturFocusProvider } from './kontur-focus.mjs';
import { createS3Storage } from './storage.mjs';

/**
 * INN_PROVIDER=mock|dadata|kontur; без INN_PROVIDER — по наличию ключа (Контур.Фокус, затем DaData), иначе мок.
 * Ключи: KONTUR_FOCUS_API_KEY (или KONTUR_FOCUS_KEY), DADATA_API_KEY (или DADATA_TOKEN).
 */
export function selectInnProvider(env = {}, log) {
  const konturKey = env.KONTUR_FOCUS_API_KEY || env.KONTUR_FOCUS_KEY;
  const dadataKey = env.DADATA_API_KEY || env.DADATA_TOKEN;
  const want = String(env.INN_PROVIDER || (konturKey ? 'kontur' : dadataKey ? 'dadata' : 'mock')).toLowerCase();
  try {
    if (want === 'dadata') return createDadataProvider({ token: dadataKey });
    if (want === 'kontur') return createKonturFocusProvider({ key: konturKey });
  } catch (e) {
    log?.warn?.(`onboarding: ${e.message} — проверка ИНН работает на моке`);
  }
  return createMockInnProvider();
}

/** Хранилище СТС: S3 напрямую при STORAGE_DRIVER=s3 и заданных ключах, иначе адаптер ядра. */
export function selectStorage(env = {}, coreStorage, log) {
  if (String(env.STORAGE_DRIVER || '').toLowerCase() === 's3' && env.S3_ENDPOINT && env.S3_ACCESS_KEY) {
    try {
      return createS3Storage({
        endpoint: env.S3_ENDPOINT,
        bucket: env.S3_BUCKET || 'reisk-docs',
        region: env.S3_REGION || 'ru-central1',
        accessKey: env.S3_ACCESS_KEY,
        secretKey: env.S3_SECRET_KEY,
      });
    } catch (e) {
      log?.warn?.(`onboarding: ${e.message} — СТС пишутся в хранилище ядра`);
    }
  }
  return coreStorage;
}
