// LocalLedger: цепочка блоков, подписи, подмена → обнаружение, расхождение узлов, идемпотентность, персистентность.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalLedger, isLedgerAdapter } from '../../src/modules/dlt/adapters/ledger.mjs';
import { verifyChain, computeBlockHash, recordHash } from '../../src/modules/dlt/chain.mjs';
import { ZERO_HASH } from '../../src/modules/dlt/canonical.mjs';
import { scanForPii } from '../../src/modules/dlt/record-schema.mjs';
import { FabricLedger } from '../../src/modules/dlt/adapters/fabric.mjs';
import { createLedger } from '../../src/modules/dlt/adapters/ledger.mjs';

const ORDER = '3f2b8c1e-7a4d-4e9b-9c2a-1d5e6f7a8b9c';
let tick = 0;
const clock = () => new Date(Date.UTC(2026, 11, 5, 10, 0, tick++)).toISOString();
const at = (m) => new Date(Date.UTC(2026, 11, 5, 8, m)).toISOString();
const H = { etrn: '1'.repeat(64), upd: '2'.repeat(64), weight_photo: '3'.repeat(64) };

async function fill(ledger, orderId = ORDER) {
  await ledger.append({ kind: 'terms', order_id: orderId, at: at(0), freight_kop: 5_000_000, demurrage_rate_kop_per_hour: 100_000, free_minutes: 240 });
  await ledger.append({ kind: 'status', order_id: orderId, at: at(1), status: 'in_transit' });
  await ledger.append({ kind: 'loading', order_id: orderId, at: at(1), loaded_at: at(1) });
  for (const [t, h] of Object.entries(H)) await ledger.append({ kind: 'document', order_id: orderId, at: at(2), doc_type: t, doc_hash: h });
  await ledger.append({ kind: 'demurrage', order_id: orderId, at: at(3), demurrage_minutes: 300 });
  await ledger.append({ kind: 'unloading', order_id: orderId, at: at(400), unloaded_at: at(400) });
  await ledger.append({ kind: 'status', order_id: orderId, at: at(400), status: 'unloaded' });
}

test('LocalLedger реализует интерфейс LedgerAdapter; FabricLedger тоже', async () => {
  const l = await createLocalLedger({ store: 'memory', clock });
  assert.equal(isLedgerAdapter(l), true);
  assert.equal(isLedgerAdapter(new FabricLedger()), true);
  // по умолчанию — local; fabric без пакета/сертификатов даёт понятную ошибку, а не падение процесса
  assert.equal((await createLedger({ env: { DLT_STORE: 'memory' } })).kind, 'local');
  await assert.rejects(createLedger({ env: { DLT_LEDGER: 'fabric' } }), /fabric-gateway|FABRIC_/);
  await assert.rejects(createLedger({ env: { DLT_LEDGER: 'eth' } }), /local или fabric/);
});

test('цепочка: prev_hash, хэши, подписи; наблюдатель держит реплику', async () => {
  const l = await createLocalLedger({ store: 'memory', clock });
  await fill(l);
  const blocks = await l.getChain({ limit: 100 });
  assert.equal(blocks.length, 9);
  assert.equal(blocks[0].prev_hash, ZERO_HASH);
  for (let i = 1; i < blocks.length; i += 1) assert.equal(blocks[i].prev_hash, blocks[i - 1].hash);
  for (const b of blocks) {
    assert.equal(b.record_hash, recordHash(b.record));
    assert.equal(b.hash, computeBlockHash(b));
    assert.match(b.signature, /^[A-Za-z0-9+/=]{80,}$/);
  }
  const v = await l.verifyIntegrity();
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.observers[0].height, 9);
  assert.deepEqual(v.divergences, []);
  // в блоках нет ПДн
  assert.deepEqual(scanForPii(blocks.map((b) => b.record)), []); // подпись — случайный base64, проверяем данные
});

test('подмена записи в БД платформы (raw) → RECORD_HASH_MISMATCH и расхождение с наблюдателем', async () => {
  const l = await createLocalLedger({ store: 'memory', clock });
  await fill(l);
  await l.tamper(1, { freight_kop: 9_000_000 }, 'raw');
  const v = await l.verifyIntegrity();
  assert.equal(v.ok, false);
  assert.equal(v.tampered, true);
  assert.deepEqual(v.platform.issues.map((x) => [x.index, x.code]), [[1, 'RECORD_HASH_MISMATCH']]);
  assert.equal(v.observers[0].ok, true, 'реплика наблюдателя цела');
  assert.equal(v.divergences.length, 1);
  assert.equal(v.divergences[0].index, 1);
  assert.equal(v.divergences[0].code, 'HASH_DIVERGENCE');
  assert.equal(v.divergences[0].order_id, ORDER);
  // восстановление из реплики
  const healed = await l.healFromObserver();
  assert.deepEqual(healed.fixed, [1]);
  assert.equal((await l.verifyIntegrity()).ok, true);
});

test('инсайдер с ключом переподписал хвост цепочки → платформа «валидна», но наблюдатель расходится', async () => {
  const l = await createLocalLedger({ store: 'memory', clock });
  await fill(l);
  await l.tamper(4, { doc_hash: 'f'.repeat(64) }, 'resign');
  const v = await l.verifyIntegrity();
  assert.equal(v.platform.ok, true, 'цепочка платформы сама по себе сходится');
  assert.equal(v.ok, false);
  assert.equal(v.tampered, true);
  assert.deepEqual(v.divergences.map((d) => d.index), [4, 5, 6, 7, 8, 9]);
  // контракт видит расхождение реплик по документу
  const { result } = await l.verifyAndAuthorize({ order_id: ORDER, dryRun: true });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => r.code === 'REPLICA_MISMATCH' && r.doc_type === 'etrn'));
});

test('verifyChain ловит выпадение блока и чужую подпись', async () => {
  const l = await createLocalLedger({ store: 'memory', clock });
  await fill(l);
  const blocks = await l.getChain({ limit: 100 });
  const keys = l.publicKeys;
  const gap = verifyChain([blocks[0], blocks[2]], keys);
  assert.ok(gap.issues.some((x) => x.code === 'INDEX_GAP'));
  assert.ok(gap.issues.some((x) => x.code === 'PREV_HASH_MISMATCH'));
  const forged = { ...blocks[0], signature: blocks[1].signature };
  assert.ok(verifyChain([forged], keys).issues.some((x) => x.code === 'BAD_SIGNATURE'));
  assert.ok(verifyChain([{ ...blocks[0], signer: 'mallory' }], keys).issues.some((x) => x.code === 'UNKNOWN_SIGNER' || x.code === 'BLOCK_HASH_MISMATCH'));
});

test('наблюдатель не принимает подложный блок и фиксирует alert', async () => {
  const l = await createLocalLedger({ store: 'memory', clock });
  await fill(l);
  const o = l.observers[0];
  const last = (await l.getChain({ from: 9, limit: 1 }))[0];
  const fake = { ...last, index: 10, prev_hash: last.hash, record: { ...last.record, status: 'paid' } };
  const r = await o.replicate(fake);
  assert.equal(r.accepted, false);
  assert.ok(o.alerts.length >= 1);
  assert.equal(await o.store.height(), 9);
  // повтор уже принятого блока — не ошибка
  assert.equal((await o.replicate(last)).duplicate, true);
  // другой блок под существующим индексом — попытка форка
  assert.equal((await o.replicate({ ...last, hash: 'e'.repeat(64) })).accepted, false);
});

test('отставание наблюдателя — не подмена; catchUp догоняет', async () => {
  const l = await createLocalLedger({ store: 'memory', clock });
  const o = l.observers[0];
  l.observers = []; // наблюдатель «оффлайн»
  await fill(l);
  l.observers = [o];
  let v = await l.verifyIntegrity();
  assert.equal(v.ok, false);
  assert.equal(v.tampered, false, 'только MISSING_ON_OBSERVER');
  assert.ok(v.divergences.every((d) => d.code === 'MISSING_ON_OBSERVER'));
  assert.equal(await o.catchUp(await l.store.all()), 9);
  v = await l.verifyIntegrity();
  assert.equal(v.ok, true);
  // сбой одной репликации → следующая запись сама догоняет наблюдателя
  const orig = o.replicate.bind(o);
  o.replicate = async () => { throw new Error('сеть недоступна'); };
  await l.append({ kind: 'status', order_id: ORDER, at: at(600), status: 'paid' });
  o.replicate = orig;
  assert.equal(await o.store.height(), 9);
  await l.append({ kind: 'status', order_id: ORDER, at: at(601), status: 'dispute' });
  assert.equal(await o.store.height(), 11);
  assert.equal((await l.verifyIntegrity()).ok, true);
});

test('идемпотентная запись: тот же ключ / то же содержимое → тот же блок', async () => {
  const l = await createLocalLedger({ store: 'memory', clock });
  const rec = { kind: 'document', order_id: ORDER, at: at(2), doc_type: 'etrn', doc_hash: H.etrn };
  const a = await l.append(rec);
  const b = await l.append({ ...rec });
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(b.block.index, a.block.index);
  const c = await l.append({ ...rec, at: at(3) }, { idempotencyKey: 'document.signed:doc-1:doc:etrn' });
  const d = await l.append({ ...rec, at: at(9) }, { idempotencyKey: 'document.signed:doc-1:doc:etrn' });
  assert.equal(c.duplicate, false);
  assert.equal(d.duplicate, true);
  assert.equal(d.block.index, c.block.index);
  // параллельные одинаковые записи сериализуются и не дублируются
  const rs = await Promise.all(Array.from({ length: 8 }, () => l.append({ kind: 'status', order_id: ORDER, at: at(5), status: 'loading' })));
  assert.equal(rs.filter((r) => !r.duplicate).length, 1);
  assert.equal(await l.height(), 3);
  assert.equal((await l.verifyIntegrity()).ok, true);
});

test('verifyAndAuthorize записывает решение; повтор не создаёт второй авторизации', async () => {
  const l = await createLocalLedger({ store: 'memory', clock });
  await fill(l);
  const first = await l.verifyAndAuthorize({ order_id: ORDER, presented: { ...H }, claimed_amount_kop: 5_100_000 });
  assert.equal(first.result.ok, true, JSON.stringify(first.result.reasons));
  assert.equal(first.result.amount_kop, 5_100_000); // 60 мин сверх × 1000 ₽/ч
  assert.equal(first.block.record.kind, 'authorization');
  const again = await l.verifyAndAuthorize({ order_id: ORDER });
  assert.equal(again.result.duplicate, true);
  assert.equal(again.block, null);
  assert.equal((await l.getHistory(ORDER)).filter((b) => b.record.kind === 'authorization').length, 1);
});

test('отказ контракта фиксируется блоком rejection (без дублей на том же состоянии)', async () => {
  const l = await createLocalLedger({ store: 'memory', clock });
  await fill(l);
  const r1 = await l.verifyAndAuthorize({ order_id: ORDER, presented: { ...H, upd: '0'.repeat(64) } });
  assert.equal(r1.result.ok, false);
  assert.deepEqual(r1.block.record.reason_codes, ['HASH_MISMATCH']);
  const r2 = await l.verifyAndAuthorize({ order_id: ORDER, presented: { ...H, upd: '0'.repeat(64) } });
  assert.equal(r2.block.index, r1.block.index + 1, 'новое состояние (после блока rejection) — новый отказ');
  const dry = await l.verifyAndAuthorize({ order_id: 'nope-1', dryRun: true });
  assert.equal(dry.result.ok, false);
  assert.equal(dry.block, null);
});

test('персистентность в файлы: перезапуск поднимает обе реплики и ключи', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlt-test-'));
  try {
    const l1 = await createLocalLedger({ store: 'file', dataDir: dir, clock });
    await fill(l1);
    const head1 = (await l1.status()).platform.head;
    assert.ok(fs.existsSync(path.join(dir, 'platform.chain.jsonl')));
    assert.ok(fs.existsSync(path.join(dir, 'observer.chain.jsonl')));
    assert.equal((fs.statSync(path.join(dir, 'keys', 'platform.pem')).mode & 0o777), 0o600);
    const l2 = await createLocalLedger({ store: 'file', dataDir: dir, clock });
    const st = await l2.status();
    assert.equal(st.platform.height, 9);
    assert.equal(st.platform.head, head1);
    assert.equal(st.observers[0].height, 9);
    assert.equal((await l2.verifyIntegrity()).ok, true);
    // подмена строки прямо в файле платформы обнаруживается после рестарта
    const f = path.join(dir, 'platform.chain.jsonl');
    const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
    const b = JSON.parse(lines[0]);
    b.record.freight_kop = 1;
    lines[0] = JSON.stringify(b);
    fs.writeFileSync(f, lines.join('\n') + '\n');
    const l3 = await createLocalLedger({ store: 'file', dataDir: dir, clock });
    const v = await l3.verifyIntegrity();
    assert.equal(v.ok, false);
    assert.equal(v.divergences[0].index, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ротация/потеря приватного ключа: старые блоки проверяются по реестру открытых ключей', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlt-keys-'));
  try {
    const l1 = await createLocalLedger({ store: 'file', dataDir: dir, clock });
    await fill(l1);
    const oldSigner = (await l1.getChain({ limit: 1 }))[0].signer;
    assert.match(oldSigner, /^platform:[0-9a-f]{16}$/);
    fs.rmSync(path.join(dir, 'keys', 'platform.pem')); // ключ платформы «потерян» → при старте сгенерируется новый
    fs.rmSync(path.join(dir, 'keys', 'observer.pem'));
    const l2 = await createLocalLedger({ store: 'file', dataDir: dir, clock });
    assert.notEqual(l2.identity.keyId, oldSigner);
    await l2.append({ kind: 'status', order_id: ORDER, at: at(500), status: 'paid' });
    const v = await l2.verifyIntegrity();
    assert.equal(v.ok, true, JSON.stringify(v.platform.issues.concat(v.observers[0].issues)));
    const st = await l2.status();
    assert.equal(st.public_keys.filter((k) => k.node_id === 'platform').length, 2);
    // а вот блок, подписанный ключом не из реестра, отвергается
    const stranger = await createLocalLedger({ store: 'memory', clock });
    await stranger.append({ kind: 'status', order_id: ORDER, at: at(1), status: 'paid' });
    const foreign = (await stranger.getChain({ limit: 1 }))[0];
    assert.ok(verifyChain([foreign], l2.publicKeys).issues.some((x) => x.code === 'UNKNOWN_SIGNER'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
