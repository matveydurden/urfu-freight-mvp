// Фабрика StorageAdapter для модуля ЭДО.
// EDO_STORAGE: core (хранилище ядра, по умолчанию если зарегистрировано) | local | s3.
// Ключи объектов: order/<order_id>/<тип>-vN.<ext> (+ .pdf-визуализация, .sig.json подписи).
import path from 'node:path';
import { createLocalStorage, createMemoryStorage } from './storage-local.mjs';
import { createS3Storage } from './storage-s3.mjs';

export function createStorage({ config = {}, adapters = null } = {}) {
  const env = config.raw || process.env;
  const mode = env.EDO_STORAGE || (env.STORAGE_DRIVER === 's3' ? 's3' : (adapters?.has?.('storage') ? 'core' : 'local'));
  if (mode === 'core' && adapters?.has?.('storage')) {
    const core = adapters.get('storage');
    return { ...core, putObject: core.putObject.bind(core), getObject: core.getObject.bind(core), headObject: core.headObject?.bind(core), listObjects: core.listObjects?.bind(core), deleteObject: core.deleteObject?.bind(core), describe: () => ({ driver: `core:${core.driver || 'unknown'}`, bucket: core.bucket }) };
  }
  if (mode === 's3') {
    return createS3Storage({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION || 'ru-central1',
      bucket: env.S3_BUCKET,
      accessKey: env.S3_ACCESS_KEY,
      secretKey: env.S3_SECRET_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE !== '0',
    });
  }
  if (mode === 'memory') return createMemoryStorage();
  const dir = env.EDO_STORAGE_DIR || path.join(config.dataDir || path.join(process.cwd(), 'data'), 'edo-s3');
  return createLocalStorage({ dir, bucket: env.S3_BUCKET || 'reisk-docs' });
}

export function objectKey(orderId, kind, version, ext, suffix = '') {
  return `order/${orderId}/${kind}-v${version}${suffix}.${ext}`;
}
