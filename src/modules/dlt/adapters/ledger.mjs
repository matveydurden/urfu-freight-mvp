// LedgerAdapter: общий интерфейс реестра + фабрика по env.
//
// interface LedgerAdapter {
//   kind: 'local' | 'fabric'
//   init(): Promise<this>
//   append(record, { idempotencyKey? }): Promise<{ block, duplicate, replicated }>   // запись rk.dlt.v1 без ПДн
//   getHistory(orderId): Promise<Block[]>
//   getOrderState(orderId): Promise<OrderState>
//   getChain({ from, limit }): Promise<Block[]>
//   height(): Promise<number|null>
//   findDocumentHash(sha256): Promise<{ platform: Block[], observers: {[node]: Block[]} }>
//   verifyIntegrity(): Promise<{ ok, tampered, platform, observers, divergences }>
//   verifyAndAuthorize({ order_id, presented?, claimed_amount_kop? }): Promise<{ result, block }>
//   status(): Promise<object>
// }
//
// Переключение: DLT_LEDGER=local (по умолчанию) | fabric. Хранилище LocalLedger: DLT_STORE=auto|pg|file|memory.
import path from 'node:path';
import { loadNodeIdentity } from '../chain.mjs';
import { FileBlockStore, MemoryBlockStore, PgBlockStore } from '../storage.mjs';
import { FileKeyRegistry, MemoryKeyRegistry, PgKeyRegistry, publicKeysFor } from '../keys.mjs';
import { LocalLedger, ObserverNode } from './local.mjs';
import { FabricLedger, fabricConfigFromEnv } from './fabric.mjs';

export const LEDGER_METHODS = ['init', 'append', 'getHistory', 'getOrderState', 'getChain', 'height', 'findDocumentHash', 'verifyIntegrity', 'verifyAndAuthorize', 'status'];

export function isLedgerAdapter(x) {
  return Boolean(x) && typeof x === 'object' && typeof x.kind === 'string' && LEDGER_METHODS.every((m) => typeof x[m] === 'function');
}

/**
 * Создаёт LocalLedger с узлом платформы и одним наблюдателем.
 * @param {object} o
 * @param {'memory'|'file'|'pg'|'auto'} [o.store]
 * @param {object} [o.db]       pg-подобный { query(sql, params) }
 * @param {string} [o.dataDir]  каталог для файлов реплик и ключей
 */
export async function createLocalLedger({ store = 'auto', db = null, dataDir = null, env = process.env, clock } = {}) {
  const platformId = env.DLT_PLATFORM_NODE_ID || 'platform';
  const observerId = env.DLT_OBSERVER_NODE_ID || 'observer';
  const keyDir = dataDir ? path.join(dataDir, 'keys') : null;
  const platformIdentity = loadNodeIdentity({ nodeId: platformId, dir: keyDir, pem: env.DLT_PLATFORM_KEY_PEM || null });
  const observerIdentity = loadNodeIdentity({ nodeId: observerId, dir: keyDir, pem: env.DLT_OBSERVER_KEY_PEM || null });

  let kind = store;
  if (kind === 'auto') {
    kind = 'file';
    if (db) {
      try {
        await new PgBlockStore(platformId, db).init();
        kind = 'pg';
      } catch {
        kind = dataDir ? 'file' : 'memory';
      }
    } else if (!dataDir) {
      kind = 'memory';
    }
  }
  const mk = (nodeId) => {
    if (kind === 'pg') return new PgBlockStore(nodeId, db);
    if (kind === 'file') return new FileBlockStore(nodeId, path.join(dataDir, `${nodeId}.chain.jsonl`));
    return new MemoryBlockStore(nodeId);
  };
  // Реестр открытых ключей — рядом с блоками: при потере/ротации приватного ключа старые блоки проверяются.
  const registry = kind === 'pg' ? new PgKeyRegistry(db) : kind === 'file' ? new FileKeyRegistry(path.join(dataDir, 'keys', 'registry.json')) : new MemoryKeyRegistry();
  await registry.init();
  await registry.register(platformIdentity);
  await registry.register(observerIdentity);
  const platformKeys = await publicKeysFor(registry, platformId);
  const observerKeys = Object.fromEntries(Object.entries(await publicKeysFor(registry, observerId)).map(([k, v]) => [k.split(':')[1], v]));
  const observer = new ObserverNode({
    store: mk(observerId),
    identity: observerIdentity,
    trustedKeys: platformKeys, // наблюдатель доверяет только ключам узла платформы
    ownKeys: observerKeys,
  });
  const ledger = new LocalLedger({ platformStore: mk(platformId), platformIdentity, observers: [observer], clock, platformKeys });
  ledger.storeKind = kind;
  ledger.keyRegistry = registry;
  await ledger.init();
  return ledger;
}

export async function createLedger({ env = process.env, db = null, dataDir = null, onPaymentAuthorized = null, clock } = {}) {
  const mode = (env.DLT_LEDGER || 'local').toLowerCase();
  if (mode === 'fabric') {
    const ledger = new FabricLedger(fabricConfigFromEnv(env), { onPaymentAuthorized });
    await ledger.init();
    return ledger;
  }
  if (mode !== 'local') throw new Error(`DLT_LEDGER=${mode}: ожидается local или fabric`);
  return createLocalLedger({ store: (env.DLT_STORE || 'auto').toLowerCase(), db, dataDir, env, clock });
}
