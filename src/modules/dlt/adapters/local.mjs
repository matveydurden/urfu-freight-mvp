// LocalLedger — реализация LedgerAdapter без Fabric: append-only блоки с prev_hash, SHA-256,
// подпись узла платформы Ed25519; второй узел «наблюдатель» (банк/страховая) хранит реплику,
// проверяет каждый блок открытым ключом платформы, ставит свою подпись (endorsement) и позволяет
// обнаружить подмену: прямую правку строки в БД платформы, переподписанную цепочку, потерю блоков.
import { canonicalJson, sha256Hex, ZERO_HASH } from '../canonical.mjs';
import { assertValidRecord, SCHEMA_VERSION } from '../record-schema.mjs';
import { checkBlock, compareReplicas, makeBlock, recordHash, computeBlockHash, signHash, verifyChain, verifyHashSignature } from '../chain.mjs';
import { CONTRACT_VERSION, foldOrderState, verifyAndAuthorize } from '../contract.mjs';

export class ObserverNode {
  /**
   * @param {object} o
   * @param {object} o.store          BlockStore реплики
   * @param {object} o.identity       ключ наблюдателя (для endorsement)
   * @param {object} o.trustedKeys    { [signerNodeId]: publicKey } — открытые ключи узлов, которым доверяем
   */
  constructor({ store, identity, trustedKeys, ownKeys = null }) {
    this.store = store;
    this.identity = identity;
    this.trustedKeys = trustedKeys;
    // все когда-либо зарегистрированные ключи наблюдателя (для проверки прошлых endorsement после ротации)
    this.ownKeys = { [identity.fingerprint]: identity.publicKey, ...(ownKeys || {}) };
    this.alerts = [];
  }

  /** Подпись наблюдателя над hash блока: '<fingerprint>.<base64>'. */
  endorse(hash) {
    return `${this.identity.fingerprint}.${signHash(hash, this.identity.privateKey)}`;
  }

  verifyEndorsement(block) {
    const [fp, sig] = String(block.endorsement || '').split('.', 2);
    const key = this.ownKeys[fp];
    return Boolean(key && sig && verifyHashSignature(block.hash, sig, key));
  }

  get nodeId() {
    return this.identity.nodeId;
  }

  async init() {
    await this.store.init();
  }

  /** Принимает блок от платформы. Невалидный блок не принимается, а фиксируется в alerts. */
  async replicate(block) {
    const last = await this.store.last();
    if (last && block.index <= last.index) {
      const mine = await this.store.getByIndex(block.index);
      if (mine && mine.hash === block.hash) return { accepted: true, duplicate: true };
      return this.#alert(block, [{ index: block.index, code: 'FORK_ATTEMPT' }]);
    }
    const issues = checkBlock(block, last, this.trustedKeys);
    if (issues.length) return this.#alert(block, issues);
    const replica = { ...block, endorsement: this.endorse(block.hash) };
    await this.store.append(replica);
    return { accepted: true, duplicate: false };
  }

  /** Докачка недостающих блоков (после рестарта/отставания). */
  async catchUp(platformBlocks) {
    const h = await this.store.height();
    let accepted = 0;
    for (const b of platformBlocks.slice(h)) {
      const r = await this.replicate(b);
      if (!r.accepted) break;
      accepted += 1;
    }
    return accepted;
  }

  #alert(block, issues) {
    const alert = { at: new Date().toISOString(), index: block.index, hash: block.hash, issues };
    this.alerts.push(alert);
    if (this.alerts.length > 200) this.alerts.shift();
    return { accepted: false, issues };
  }
}

export class LocalLedger {
  /**
   * @param {object} o
   * @param {object} o.platformStore   BlockStore узла платформы
   * @param {object} o.platformIdentity ключ узла платформы
   * @param {ObserverNode[]} [o.observers]
   * @param {() => string} [o.clock]
   */
  constructor({ platformStore, platformIdentity, observers = [], clock = () => new Date().toISOString(), platformKeys = null }) {
    this.kind = 'local';
    this.store = platformStore;
    this.identity = platformIdentity;
    this.observers = observers;
    this.clock = clock;
    this.queue = Promise.resolve();
    // открытые ключи узла платформы: текущий + все прежние из реестра ключей
    this.publicKeys = { ...(platformKeys || {}), [platformIdentity.keyId]: platformIdentity.publicKey };
  }

  async init() {
    await this.store.init();
    for (const o of this.observers) {
      await o.init();
      await o.catchUp(await this.store.all());
    }
    return this;
  }

  // Все записи сериализуются: в один момент времени дописывается ровно один блок.
  #serial(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  static idempotencyKeyFor(record, explicitKey) {
    return explicitKey ? sha256Hex(`idem:${explicitKey}`) : sha256Hex(`rec:${canonicalJson(record)}`);
  }

  /**
   * Дописывает запись (после валидации схемы и проверки на ПДн).
   * @returns {Promise<{block:object, duplicate:boolean, replicated:Array}>}
   */
  async append(input, { idempotencyKey = null } = {}) {
    const record = assertValidRecord({ schema: SCHEMA_VERSION, ...input });
    const key = LocalLedger.idempotencyKeyFor(record, idempotencyKey);
    return this.#serial(async () => {
      const existing = await this.store.getByIdempotencyKey(key);
      if (existing) return { block: existing, duplicate: true, replicated: [] };
      const last = await this.store.last();
      const block = makeBlock({
        index: (last?.index || 0) + 1,
        prev_hash: last?.hash || ZERO_HASH,
        record,
        timestamp: this.clock(),
        idempotency_key: key,
        node: this.identity,
      });
      await this.store.append(block);
      const replicated = [];
      for (const o of this.observers) {
        try {
          let r = await o.replicate(block);
          // наблюдатель отстал (прошлая репликация не дошла) — докачиваем недостающие блоки по порядку
          if (!r.accepted && r.issues?.some((i) => i.code === 'INDEX_GAP')) {
            await o.catchUp(await this.store.all());
            r = { accepted: (await o.store.height()) >= block.index, caught_up: true };
          }
          replicated.push({ node: o.nodeId, ...r });
        } catch (e) {
          replicated.push({ node: o.nodeId, accepted: false, error: e.message });
        }
      }
      return { block, duplicate: false, replicated };
    });
  }

  async getChain({ from = 1, limit = 100 } = {}) {
    return this.store.list({ from, limit });
  }

  async height() {
    return this.store.height();
  }

  async getHistory(orderId) {
    return this.store.listByOrder(orderId);
  }

  async getOrderState(orderId) {
    const blocks = await this.store.listByOrder(orderId);
    return foldOrderState(blocks.map((b) => b.record));
  }

  async findDocumentHash(hash) {
    const h = String(hash || '').toLowerCase();
    const platform = await this.store.findByDocHash(h);
    const observers = {};
    for (const o of this.observers) observers[o.nodeId] = await o.store.findByDocHash(h);
    return { platform, observers };
  }

  /** Проверка целостности обоих узлов и сверка реплик. */
  async verifyIntegrity() {
    const platformBlocks = await this.store.all();
    const platform = { node: this.identity.nodeId, ...verifyChain(platformBlocks, this.publicKeys) };
    const observers = [];
    const divergences = [];
    for (const o of this.observers) {
      const oBlocks = await o.store.all();
      const v = verifyChain(oBlocks, this.publicKeys);
      // Проверяем и подписи наблюдателя над репликой.
      for (const b of oBlocks) {
        if (!o.verifyEndorsement(b)) {
          v.issues.push({ index: b.index, code: 'BAD_ENDORSEMENT' });
        }
      }
      v.ok = v.issues.length === 0;
      observers.push({ node: o.nodeId, ...v, alerts: o.alerts.slice(-20) });
      for (const d of compareReplicas(platformBlocks, oBlocks)) divergences.push({ observer: o.nodeId, ...d });
    }
    const lagOnly = divergences.every((d) => d.code === 'MISSING_ON_OBSERVER');
    return {
      ok: platform.ok && observers.every((x) => x.ok) && divergences.length === 0,
      tampered: !platform.ok || observers.some((x) => !x.ok) || (divergences.length > 0 && !lagOnly),
      checked_at: this.clock(),
      platform,
      observers,
      divergences,
    };
  }

  /**
   * Смарт-контракт VerifyAndAuthorize поверх локального реестра.
   * Результат (authorization/rejection) сам записывается в реестр. Успех — идемпотентен по order_id.
   */
  async verifyAndAuthorize({ order_id, presented = null, claimed_amount_kop = null, required_docs, dryRun = false } = {}) {
    const blocks = await this.store.listByOrder(order_id);
    const state = foldOrderState(blocks.map((b) => b.record));
    let replica_doc_hashes = null;
    if (this.observers.length) {
      const oBlocks = await this.observers[0].store.listByOrder(order_id);
      replica_doc_hashes = foldOrderState(oBlocks.map((b) => b.record)).doc_hashes;
    }
    const now = this.clock();
    const result = verifyAndAuthorize({ order_id, state, presented, replica_doc_hashes, claimed_amount_kop, required_docs }, now);
    if (result.ok && result.duplicate) return { result, block: null };
    if (dryRun || !state.order_id) return { result, block: null }; // dryRun или по рейсу нет ни одной записи

    let rec;
    let key;
    if (result.ok) {
      rec = { kind: 'authorization', order_id, at: now, source_event: 'contract', amount_kop: result.amount_kop, ...result.breakdown, contract_version: CONTRACT_VERSION };
      key = `auth:${order_id}`;
    } else {
      rec = { kind: 'rejection', order_id, at: now, source_event: 'contract', reason_codes: result.reasons.map((r) => r.code), contract_version: CONTRACT_VERSION };
      // Одинаковый отказ на одном и том же состоянии реестра не плодит блоки.
      key = `reject:${order_id}:${blocks.length ? blocks[blocks.length - 1].hash : ''}:${rec.reason_codes.join(',')}`;
    }
    const { block, duplicate } = await this.append(rec, { idempotencyKey: key });
    if (result.ok && duplicate) result.duplicate = true; // гонка двух параллельных авторизаций
    return { result, block };
  }

  async status() {
    const height = await this.store.height();
    const last = await this.store.last();
    const observers = [];
    for (const o of this.observers) {
      const ol = await o.store.last();
      observers.push({ node: o.nodeId, height: await o.store.height(), head: ol?.hash || ZERO_HASH, fingerprint: o.identity.fingerprint, alerts: o.alerts.length });
    }
    return {
      kind: this.kind,
      platform: { node: this.identity.nodeId, height, head: last?.hash || ZERO_HASH, fingerprint: this.identity.fingerprint },
      observers,
      // реестр открытых ключей (все версии): по нему любой участник может перепроверить подписи блоков
      public_keys: this.keyRegistry
        ? (await this.keyRegistry.all()).map(({ key_id, node_id, public_key_pem, created_at }) => ({ key_id, node_id, public_key_pem, created_at }))
        : [
          { key_id: this.identity.keyId, node_id: this.identity.nodeId, public_key_pem: this.identity.publicKeyPem },
          ...this.observers.map((o) => ({ key_id: o.identity.keyId, node_id: o.nodeId, public_key_pem: o.identity.publicKeyPem })),
        ],
    };
  }

  // ---------------- Демо: подмена и восстановление ----------------

  /**
   * Подменяет запись блока на узле платформы (имитация злоумышленника с доступом к БД).
   * mode='raw' — правит только запись (хэши не пересчитаны → видно по RECORD_HASH_MISMATCH);
   * mode='resign' — инсайдер с ключом платформы пересчитывает хэши и переподписывает хвост цепочки:
   *                 цепочка платформы снова «валидна», но реплика наблюдателя расходится (HASH_DIVERGENCE).
   */
  async tamper(index, patch, mode = 'raw') {
    return this.#serial(async () => {
      const blocks = await this.store.all();
      const target = blocks[index - 1];
      if (!target) throw Object.assign(new Error(`Нет блока ${index}`), { statusCode: 404 });
      target.record = { ...target.record, ...patch };
      if (mode === 'raw') {
        await this.store.rewrite(index, target);
        return { index, mode };
      }
      let prev = blocks[index - 2] || null;
      for (let i = index - 1; i < blocks.length; i += 1) {
        const b = blocks[i];
        b.prev_hash = prev ? prev.hash : ZERO_HASH;
        b.record_hash = recordHash(b.record);
        b.hash = computeBlockHash(b);
        b.signature = signHash(b.hash, this.identity.privateKey);
        await this.store.rewrite(b.index, b);
        prev = b;
      }
      return { index, mode, rewritten: blocks.length - index + 1 };
    });
  }

  /** Восстанавливает узел платформы из валидной реплики наблюдателя (блоки с расхождением). */
  async healFromObserver() {
    return this.#serial(async () => {
      const o = this.observers[0];
      if (!o) throw new Error('Нет узла-наблюдателя');
      const oBlocks = await o.store.all();
      const v = verifyChain(oBlocks, this.publicKeys);
      if (!v.ok) throw new Error('Реплика наблюдателя сама не проходит проверку — восстановление невозможно');
      const pBlocks = await this.store.all();
      const fixed = [];
      for (const d of compareReplicas(pBlocks, oBlocks)) {
        if (d.code !== 'HASH_DIVERGENCE') continue;
        const { endorsement, ...clean } = oBlocks[d.index - 1];
        await this.store.rewrite(d.index, clean);
        fixed.push(d.index);
      }
      return { fixed };
    });
  }
}
