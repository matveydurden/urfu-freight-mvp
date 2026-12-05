// Хранилища блоков одного узла. Интерфейс BlockStore:
//   init(), height(), last(), list({from, limit}), all(), getByIndex(i), getByIdempotencyKey(k),
//   listByOrder(orderId), findByDocHash(hash), append(block), rewrite(index, block) — только для демо подмены/лечения.
// append строго append-only: индекс должен быть height+1, иначе ошибка (защита от форка).
import fs from 'node:fs';
import path from 'node:path';

function cloneBlock(b) {
  return b ? JSON.parse(JSON.stringify(b)) : null;
}

export class MemoryBlockStore {
  constructor(nodeId = 'node') {
    this.nodeId = nodeId;
    this.blocks = [];
    this.byKey = new Map();
  }
  async init() {}
  async height() {
    return this.blocks.length;
  }
  async last() {
    return cloneBlock(this.blocks[this.blocks.length - 1] || null);
  }
  async list({ from = 1, limit = 100 } = {}) {
    return this.blocks.slice(Math.max(0, from - 1), Math.max(0, from - 1) + limit).map(cloneBlock);
  }
  async all() {
    return this.blocks.map(cloneBlock);
  }
  async getByIndex(i) {
    return cloneBlock(this.blocks[i - 1] || null);
  }
  async getByIdempotencyKey(key) {
    const i = this.byKey.get(key);
    return i ? cloneBlock(this.blocks[i - 1]) : null;
  }
  async listByOrder(orderId) {
    return this.blocks.filter((b) => b.record?.order_id === orderId).map(cloneBlock);
  }
  async findByDocHash(hash) {
    return this.blocks.filter((b) => b.record?.doc_hash === hash).map(cloneBlock);
  }
  async append(block) {
    if (block.index !== this.blocks.length + 1) {
      throw Object.assign(new Error(`append-only: ожидался индекс ${this.blocks.length + 1}, получен ${block.index}`), { code: 'DLT_CONFLICT' });
    }
    if (this.byKey.has(block.idempotency_key)) {
      throw Object.assign(new Error('Дубликат idempotency_key'), { code: 'DLT_DUPLICATE' });
    }
    this.blocks.push(cloneBlock(block));
    this.byKey.set(block.idempotency_key, block.index);
  }
  async rewrite(index, block) {
    if (!this.blocks[index - 1]) throw new Error(`Нет блока ${index}`);
    this.blocks[index - 1] = cloneBlock(block);
  }
}

/** Файл JSONL (по строке на блок). Загружается в память при init, дописывается appendFileSync + fsync. */
export class FileBlockStore extends MemoryBlockStore {
  constructor(nodeId, filePath) {
    super(nodeId);
    this.filePath = filePath;
  }
  async init() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.blocks = [];
    this.byKey = new Map();
    if (!fs.existsSync(this.filePath)) return;
    const lines = fs.readFileSync(this.filePath, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      const b = JSON.parse(line);
      this.blocks.push(b);
      this.byKey.set(b.idempotency_key, b.index);
    }
  }
  async append(block) {
    await super.append(block);
    const fd = fs.openSync(this.filePath, 'a', 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify(block)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  async rewrite(index, block) {
    await super.rewrite(index, block);
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, this.blocks.map((b) => JSON.stringify(b)).join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
}

/**
 * PostgreSQL (таблица dlt_blocks из db/migrations/060_dlt_ledger.sql).
 * Обе реплики (platform, observer) лежат в одной таблице с разным node_id — в MVP узлы в одном процессе;
 * в бою реплика наблюдателя живёт в его собственной БД/peer.
 */
export class PgBlockStore {
  constructor(nodeId, db, table = 'dlt_blocks') {
    this.nodeId = nodeId;
    this.db = db;
    this.table = table;
  }
  static rowToBlock(r) {
    const b = {
      index: Number(r.idx),
      timestamp: r.ts,
      prev_hash: r.prev_hash,
      record_hash: r.record_hash,
      idempotency_key: r.idempotency_key,
      signer: r.signer,
      hash: r.hash,
      signature: r.signature,
      record: typeof r.record === 'string' ? JSON.parse(r.record) : r.record,
    };
    if (r.endorsement) b.endorsement = r.endorsement;
    return b;
  }
  async q(sql, params) {
    const res = await this.db.query(sql, params);
    return res.rows || [];
  }
  async init() {
    await this.q(`SELECT 1 FROM ${this.table} LIMIT 1`, []);
  }
  async height() {
    const [r] = await this.q(`SELECT COALESCE(MAX(idx),0) AS h FROM ${this.table} WHERE node_id=$1`, [this.nodeId]);
    return Number(r.h);
  }
  async last() {
    const [r] = await this.q(`SELECT * FROM ${this.table} WHERE node_id=$1 ORDER BY idx DESC LIMIT 1`, [this.nodeId]);
    return r ? PgBlockStore.rowToBlock(r) : null;
  }
  async list({ from = 1, limit = 100 } = {}) {
    const rows = await this.q(`SELECT * FROM ${this.table} WHERE node_id=$1 AND idx>=$2 ORDER BY idx LIMIT $3`, [this.nodeId, from, limit]);
    return rows.map(PgBlockStore.rowToBlock);
  }
  async all() {
    const rows = await this.q(`SELECT * FROM ${this.table} WHERE node_id=$1 ORDER BY idx`, [this.nodeId]);
    return rows.map(PgBlockStore.rowToBlock);
  }
  async getByIndex(i) {
    const [r] = await this.q(`SELECT * FROM ${this.table} WHERE node_id=$1 AND idx=$2`, [this.nodeId, i]);
    return r ? PgBlockStore.rowToBlock(r) : null;
  }
  async getByIdempotencyKey(key) {
    const [r] = await this.q(`SELECT * FROM ${this.table} WHERE node_id=$1 AND idempotency_key=$2`, [this.nodeId, key]);
    return r ? PgBlockStore.rowToBlock(r) : null;
  }
  async listByOrder(orderId) {
    const rows = await this.q(`SELECT * FROM ${this.table} WHERE node_id=$1 AND order_id=$2 ORDER BY idx`, [this.nodeId, orderId]);
    return rows.map(PgBlockStore.rowToBlock);
  }
  async findByDocHash(hash) {
    const rows = await this.q(`SELECT * FROM ${this.table} WHERE node_id=$1 AND doc_hash=$2 ORDER BY idx`, [this.nodeId, hash]);
    return rows.map(PgBlockStore.rowToBlock);
  }
  async append(block) {
    try {
      await this.q(
        `INSERT INTO ${this.table} (node_id, idx, ts, prev_hash, record_hash, hash, idempotency_key, signer, signature, endorsement, order_id, kind, doc_hash, record)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)`,
        [
          this.nodeId, block.index, block.timestamp, block.prev_hash, block.record_hash, block.hash, block.idempotency_key,
          block.signer, block.signature, block.endorsement || null, block.record.order_id, block.record.kind,
          block.record.doc_hash || null, JSON.stringify(block.record),
        ],
      );
    } catch (e) {
      if (e.code === '23505') {
        throw Object.assign(new Error(`Конфликт записи блока ${block.index}: ${e.constraint || e.message}`), {
          code: String(e.constraint || '').includes('idem') ? 'DLT_DUPLICATE' : 'DLT_CONFLICT',
        });
      }
      throw e;
    }
  }
  async rewrite(index, block) {
    // Таблица защищена триггером от UPDATE/DELETE; демо-подмена явно включает dlt.allow_rewrite
    // (set_config(..., true) действует до конца неявной транзакции этого единственного запроса — пул не мешает).
    await this.q(
      `WITH s AS (SELECT set_config('dlt.allow_rewrite','on',true) AS on_)
       UPDATE ${this.table} SET ts=$3, prev_hash=$4, record_hash=$5, hash=$6, signature=$7, record=$8::jsonb, doc_hash=$9
         FROM s WHERE node_id=$1 AND idx=$2 AND s.on_ = 'on'`,
      [this.nodeId, index, block.timestamp, block.prev_hash, block.record_hash, block.hash, block.signature, JSON.stringify(block.record), block.record.doc_hash || null],
    );
  }
}
