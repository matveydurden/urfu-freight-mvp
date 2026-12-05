// Блоки локального реестра: append-only цепочка с prev_hash, SHA-256 и подписью узла (Ed25519, node:crypto).
// Идея та же, что buildEventChain в исходном MVP (prevHash → sha256(prevHash|payload)), но:
//  - хэшируется канонический JSON записи без ПДн, а не ФИО/тексты событий;
//  - каждый блок подписан ключом узла платформы, наблюдатель проверяет подпись открытым ключом;
//  - есть идемпотентный ключ и проверка целостности/расхождения реплик.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, sha256Hex, ZERO_HASH } from './canonical.mjs';

export function recordHash(record) {
  return sha256Hex(canonicalJson(record));
}

export function blockHeader(b) {
  return canonicalJson({
    index: b.index,
    timestamp: b.timestamp,
    prev_hash: b.prev_hash,
    record_hash: b.record_hash,
    idempotency_key: b.idempotency_key,
    signer: b.signer,
  });
}

export function computeBlockHash(b) {
  return sha256Hex(blockHeader(b));
}

export function signHash(hashHex, privateKey) {
  return crypto.sign(null, Buffer.from(hashHex, 'hex'), privateKey).toString('base64');
}

export function verifyHashSignature(hashHex, signatureB64, publicKey) {
  try {
    return crypto.verify(null, Buffer.from(hashHex, 'hex'), publicKey, Buffer.from(String(signatureB64), 'base64'));
  } catch {
    return false;
  }
}

/** Собирает и подписывает новый блок. */
export function makeBlock({ index, prev_hash, record, timestamp, idempotency_key, node }) {
  const b = {
    index,
    timestamp,
    prev_hash,
    record_hash: recordHash(record),
    idempotency_key,
    signer: node.keyId, // '<node_id>:<fingerprint>' — ключ ищется в реестре ключей (keys.mjs)
  };
  b.hash = computeBlockHash(b);
  b.signature = signHash(b.hash, node.privateKey);
  b.record = record;
  return b;
}

/**
 * Проверка одного блока относительно предыдущего.
 * @returns {Array<{index:number, code:string}>}
 */
export function checkBlock(block, prev, publicKeys) {
  const issues = [];
  const at = (code, extra = {}) => issues.push({ index: block.index, code, ...extra });
  const expectedIndex = prev ? prev.index + 1 : 1;
  if (block.index !== expectedIndex) at('INDEX_GAP', { expected: expectedIndex });
  const expectedPrev = prev ? prev.hash : ZERO_HASH;
  if (block.prev_hash !== expectedPrev) at('PREV_HASH_MISMATCH');
  let rh = null;
  try {
    rh = recordHash(block.record);
  } catch {
    rh = null;
  }
  if (rh !== block.record_hash) at('RECORD_HASH_MISMATCH');
  if (computeBlockHash(block) !== block.hash) at('BLOCK_HASH_MISMATCH');
  const pub = publicKeys?.[block.signer];
  if (!pub) at('UNKNOWN_SIGNER');
  else if (!verifyHashSignature(block.hash, block.signature, pub)) at('BAD_SIGNATURE');
  return issues;
}

/** Полная проверка цепочки. */
export function verifyChain(blocks, publicKeys) {
  const issues = [];
  let prev = null;
  for (const b of blocks) {
    issues.push(...checkBlock(b, prev, publicKeys));
    prev = b;
  }
  return { ok: issues.length === 0, height: blocks.length, head: prev ? prev.hash : ZERO_HASH, issues };
}

/**
 * Сверка двух реплик (платформа vs наблюдатель) поблочно.
 * Расхождение = разный hash/record_hash на одном индексе или блок есть только на одном узле.
 */
export function compareReplicas(platformBlocks, observerBlocks) {
  const divergences = [];
  const n = Math.max(platformBlocks.length, observerBlocks.length);
  for (let i = 0; i < n; i += 1) {
    const p = platformBlocks[i];
    const o = observerBlocks[i];
    if (p && !o) {
      divergences.push({ index: p.index, code: 'MISSING_ON_OBSERVER', platform_hash: p.hash, observer_hash: null });
      continue;
    }
    if (o && !p) {
      divergences.push({ index: o.index, code: 'MISSING_ON_PLATFORM', platform_hash: null, observer_hash: o.hash });
      continue;
    }
    let pRecordHash = null;
    try {
      pRecordHash = recordHash(p.record);
    } catch {
      pRecordHash = null;
    }
    if (p.hash !== o.hash || p.record_hash !== o.record_hash || pRecordHash !== o.record_hash) {
      divergences.push({
        index: p.index,
        code: 'HASH_DIVERGENCE',
        platform_hash: p.hash,
        observer_hash: o.hash,
        platform_record_hash: pRecordHash,
        observer_record_hash: o.record_hash,
        order_id: o.record?.order_id ?? null,
      });
    }
  }
  return divergences;
}

// ---------------- Ключи узлов ----------------

/**
 * Загружает/создаёт ключ Ed25519 узла.
 * Порядок: PEM из env → файл <dir>/<nodeId>.pem → генерация (и запись в файл, если dir задан).
 * Без dir и env — эфемерный ключ (тесты).
 */
export function loadNodeIdentity({ nodeId, dir = null, pem = null }) {
  let privateKey;
  if (pem) {
    privateKey = crypto.createPrivateKey(pem.includes('BEGIN') ? pem : Buffer.from(pem, 'base64').toString('utf8'));
  } else if (dir && fs.existsSync(path.join(dir, `${nodeId}.pem`))) {
    privateKey = crypto.createPrivateKey(fs.readFileSync(path.join(dir, `${nodeId}.pem`), 'utf8'));
  } else {
    ({ privateKey } = crypto.generateKeyPairSync('ed25519'));
    if (dir) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, `${nodeId}.pem`), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    }
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error(`Ключ узла ${nodeId} должен быть Ed25519`);
  const publicKey = crypto.createPublicKey(privateKey);
  const fingerprint = sha256Hex(publicKey.export({ type: 'spki', format: 'der' })).slice(0, 16);
  return {
    nodeId,
    keyId: `${nodeId}:${fingerprint}`,
    privateKey,
    publicKey,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    fingerprint,
  };
}
