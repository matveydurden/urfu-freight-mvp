// Реестр открытых ключей узлов (key registry). Нужен, чтобы:
//  - проверка цепочки не зависела от файла приватного ключа (потеря/ротация ключа не «ломает» старые блоки);
//  - каждый блок ссылался на конкретный ключ: signer = "<node_id>:<fingerprint>".
// Хранится там же, где блоки: PostgreSQL (dlt_node_keys, миграция 061), файл (keys/registry.json) или память.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function toEntry(identity, at) {
  return { key_id: identity.keyId, node_id: identity.nodeId, fingerprint: identity.fingerprint, public_key_pem: identity.publicKeyPem, created_at: at };
}

export class MemoryKeyRegistry {
  constructor() {
    this.entries = new Map();
  }
  async init() {}
  async register(identity) {
    if (!this.entries.has(identity.keyId)) this.entries.set(identity.keyId, toEntry(identity, new Date().toISOString()));
  }
  async all() {
    return [...this.entries.values()];
  }
}

export class FileKeyRegistry extends MemoryKeyRegistry {
  constructor(file) {
    super();
    this.file = file;
  }
  async init() {
    if (fs.existsSync(this.file)) for (const e of JSON.parse(fs.readFileSync(this.file, 'utf8'))) this.entries.set(e.key_id, e);
  }
  async register(identity) {
    if (this.entries.has(identity.keyId)) return;
    await super.register(identity);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify([...this.entries.values()], null, 2));
  }
}

export class PgKeyRegistry {
  constructor(db, table = 'dlt_node_keys') {
    this.db = db;
    this.table = table;
  }
  async init() {
    await this.db.query(`SELECT 1 FROM ${this.table} LIMIT 1`, []);
  }
  async register(identity) {
    await this.db.query(
      `INSERT INTO ${this.table} (key_id, node_id, fingerprint, public_key_pem) VALUES ($1,$2,$3,$4) ON CONFLICT (key_id) DO NOTHING`,
      [identity.keyId, identity.nodeId, identity.fingerprint, identity.publicKeyPem],
    );
  }
  async all() {
    const r = await this.db.query(`SELECT key_id, node_id, fingerprint, public_key_pem, created_at FROM ${this.table} ORDER BY created_at`, []);
    return r.rows.map((x) => ({ ...x, created_at: x.created_at instanceof Date ? x.created_at.toISOString() : x.created_at }));
  }
}

/** { [key_id]: KeyObject } для узлов nodeId (или всех). */
export async function publicKeysFor(registry, nodeId = null) {
  const out = {};
  for (const e of await registry.all()) {
    if (nodeId && e.node_id !== nodeId) continue;
    out[e.key_id] = crypto.createPublicKey(e.public_key_pem);
  }
  return out;
}
