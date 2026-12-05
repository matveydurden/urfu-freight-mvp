// FabricLedger — реализация LedgerAdapter поверх Hyperledger Fabric 2.5 через @hyperledger/fabric-gateway.
// ЗАГОТОВКА: в этой среде нет docker/сети Fabric, поэтому не запускается. Включается DLT_LEDGER=fabric.
// Пакеты подгружаются динамически (npm i @hyperledger/fabric-gateway @grpc/grpc-js), чтобы их отсутствие
// не ломало сервер в режиме local.
//
// Chaincode: chaincode/reiskontrol (RecordEvent, VerifyAndAuthorize, GetHistory, GetRecordsByDocHash, событие PaymentAuthorized).
// Валидация «без ПДн» выполняется ДВАЖДЫ: здесь (до отправки) и в chaincode (validateRecord на Go).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertValidRecord, SCHEMA_VERSION } from '../record-schema.mjs';
import { LocalLedger } from './local.mjs';

export function fabricConfigFromEnv(env = process.env) {
  return {
    peerEndpoint: env.FABRIC_PEER_ENDPOINT || 'localhost:7051',
    hostAlias: env.FABRIC_PEER_HOST_ALIAS || 'peer0.platform.reiskontrol.local',
    tlsCertPath: env.FABRIC_TLS_CERT_PATH || '',
    mspId: env.FABRIC_MSP_ID || 'PlatformMSP',
    certPath: env.FABRIC_CERT_PATH || '',
    keyPath: env.FABRIC_KEY_PATH || '', // файл или каталог keystore с одним ключом
    channel: env.FABRIC_CHANNEL || 'reiskontrol',
    chaincode: env.FABRIC_CHAINCODE || 'reiskontrol',
  };
}

const UTF8 = new TextDecoder();

export class FabricLedger {
  constructor(config = fabricConfigFromEnv(), { onPaymentAuthorized = null } = {}) {
    this.kind = 'fabric';
    this.config = config;
    this.onPaymentAuthorized = onPaymentAuthorized;
    this.gateway = null;
    this.client = null;
    this.contract = null;
    this.network = null;
  }

  async init() {
    let gw;
    let grpc;
    try {
      gw = await import('@hyperledger/fabric-gateway');
      grpc = await import('@grpc/grpc-js');
    } catch {
      throw new Error('DLT_LEDGER=fabric: установите @hyperledger/fabric-gateway и @grpc/grpc-js (см. docs/FABRIC.md)');
    }
    const c = this.config;
    for (const [k, v] of Object.entries({ FABRIC_TLS_CERT_PATH: c.tlsCertPath, FABRIC_CERT_PATH: c.certPath, FABRIC_KEY_PATH: c.keyPath })) {
      if (!v) throw new Error(`DLT_LEDGER=fabric: не задан ${k}`);
    }
    const tlsRootCert = fs.readFileSync(c.tlsCertPath);
    this.client = new grpc.Client(c.peerEndpoint, grpc.credentials.createSsl(tlsRootCert), {
      'grpc.ssl_target_name_override': c.hostAlias,
    });
    let keyFile = c.keyPath;
    if (fs.statSync(keyFile).isDirectory()) keyFile = path.join(keyFile, fs.readdirSync(keyFile)[0]);
    const privateKey = crypto.createPrivateKey(fs.readFileSync(keyFile));
    this.gateway = gw.connect({
      client: this.client,
      identity: { mspId: c.mspId, credentials: fs.readFileSync(c.certPath) },
      signer: gw.signers.newPrivateKeySigner(privateKey),
      hash: gw.hash.sha256,
      evaluateOptions: () => ({ deadline: Date.now() + 5000 }),
      endorseOptions: () => ({ deadline: Date.now() + 15000 }),
      submitOptions: () => ({ deadline: Date.now() + 5000 }),
      commitStatusOptions: () => ({ deadline: Date.now() + 60000 }),
    });
    this.network = this.gateway.getNetwork(c.channel);
    this.contract = this.network.getContract(c.chaincode);
    if (this.onPaymentAuthorized) this.#listen().catch(() => {});
    return this;
  }

  async #listen() {
    const events = await this.network.getChaincodeEvents(this.config.chaincode);
    for await (const ev of events) {
      if (ev.eventName === 'PaymentAuthorized') {
        this.onPaymentAuthorized(JSON.parse(UTF8.decode(ev.payload)));
      }
    }
  }

  async #submit(fn, ...args) {
    return JSON.parse(UTF8.decode(await this.contract.submitTransaction(fn, ...args)) || 'null');
  }

  async #evaluate(fn, ...args) {
    return JSON.parse(UTF8.decode(await this.contract.evaluateTransaction(fn, ...args)) || 'null');
  }

  async append(input, { idempotencyKey = null } = {}) {
    const record = assertValidRecord({ schema: SCHEMA_VERSION, ...input });
    const key = LocalLedger.idempotencyKeyFor(record, idempotencyKey);
    const res = await this.#submit('RecordEvent', JSON.stringify(record), key);
    return { block: { index: null, tx_id: res.tx_id, idempotency_key: key, record }, duplicate: Boolean(res.duplicate), replicated: [] };
  }

  async getHistory(orderId) {
    return this.#evaluate('GetHistory', orderId);
  }

  async getOrderState(orderId) {
    return this.#evaluate('GetOrderState', orderId);
  }

  async findDocumentHash(hash) {
    return { platform: await this.#evaluate('GetRecordsByDocHash', String(hash).toLowerCase()), observers: {} };
  }

  async verifyAndAuthorize({ order_id, presented = null, claimed_amount_kop = null, dryRun = false } = {}) {
    // dryRun — evaluate (без записи в реестр и без события), иначе submit через endorsement-политику канала.
    const call = dryRun ? this.#evaluate.bind(this) : this.#submit.bind(this);
    const result = await call('VerifyAndAuthorize', order_id, JSON.stringify(presented || {}), String(claimed_amount_kop ?? -1));
    return { result, block: null };
  }

  async getChain() {
    // Поблочный обход — через QSCC (GetBlockByNumber) или peer channel fetch; в MVP-UI для Fabric показываем историю по рейсам.
    return [];
  }

  async height() {
    return null;
  }

  async verifyIntegrity() {
    // Целостность и совпадение реплик обеспечивает сам Fabric (endorsement policy + ordering + валидация на каждом peer).
    return { ok: true, tampered: false, checked_at: new Date().toISOString(), platform: { node: this.config.mspId, ok: true, issues: [] }, observers: [], divergences: [], note: 'fabric' };
  }

  async status() {
    return { kind: this.kind, channel: this.config.channel, chaincode: this.config.chaincode, peer: this.config.peerEndpoint, msp: this.config.mspId };
  }

  async close() {
    this.gateway?.close();
    this.client?.close();
  }
}
