// Оператор ИС ЭПД — мок (по умолчанию). Имитирует жизненный цикл у оператора (Контур.Логистика / СБИС):
// приём документа, передачу титулов в ГИС ЭПД, квитанции (извещения), отказы/уточнения, сбой API.
//
// Интерфейс EpdOperatorAdapter:
//   createDocument({ orderId, kind, version, fileId, sha256 })            -> { provider_doc_id, status, receipts }
//   sendTitle({ providerDocId, kind, step, sha256, signedHash, knownSteps }) -> { status, receipts }
//   reject({ providerDocId, kind, step, reason, knownSteps })              -> { status, receipts }
//   getStatus(providerDocId)                                               -> { status, steps, receipts }
//   health()                                                               -> { ok, provider, mode, outage_since }
// Ошибка недоступности: err.code === 'OPERATOR_UNAVAILABLE' (statusCode 503).
import crypto from 'node:crypto';

const ETRN_ORDER = ['T1', 'T2', 'T3', 'T4'];

export class OperatorUnavailableError extends Error {
  constructor(provider, since) {
    super(`Оператор ИС ЭПД (${provider}) недоступен${since ? ` с ${since.toISOString()}` : ''}`);
    this.code = 'OPERATOR_UNAVAILABLE';
    this.statusCode = 503;
  }
}

export function createMockOperator({ provider = 'kontur', clock = { now: () => new Date() } } = {}) {
  const docs = new Map();
  let outageSince = null;
  const label = provider === 'sbis' ? 'СБИС ЭПД (мок)' : 'Контур.Логистика (мок)';

  const receipt = (code, text) => ({ code, text, at: clock.now().toISOString(), operator: label });
  const guard = () => { if (outageSince) throw new OperatorUnavailableError(label, outageSince); };

  function restore(providerDocId, kind, knownSteps = []) {
    // после рестарта мок восстанавливает состояние из того, что хранится у нас в БД
    if (!docs.has(providerDocId)) docs.set(providerDocId, { kind, steps: [...knownSteps], status: 'registered', receipts: [] });
    return docs.get(providerDocId);
  }

  return {
    provider,
    mode: 'mock',
    label,
    describe: () => ({ provider, mode: 'mock', label, outage_since: outageSince?.toISOString() || null }),
    /** Имитация сбоя API оператора (для сценария fallback > 4 ч) */
    setOutage(on, since = clock.now()) { outageSince = on ? new Date(since) : null; },
    async health() { return { ok: !outageSince, provider, mode: 'mock', label, outage_since: outageSince?.toISOString() || null }; },

    async createDocument({ orderId, kind, version, fileId, sha256 }) {
      guard();
      const id = `${provider === 'sbis' ? 'SB' : 'KL'}-${crypto.createHash('sha256').update(`${orderId}:${kind}:${version}:${sha256}`).digest('hex').slice(0, 12).toUpperCase()}`;
      const d = { kind, steps: [], status: 'registered', receipts: [], fileId };
      d.receipts.push(receipt('accepted', `Документ ${fileId || kind} принят оператором, проверка формата пройдена (мок)`));
      docs.set(id, d);
      return { provider_doc_id: id, status: d.status, receipts: d.receipts.slice() };
    },

    async sendTitle({ providerDocId, kind, step, sha256, signedHash, knownSteps = [] }) {
      guard();
      const d = restore(providerDocId, kind, knownSteps);
      if (d.status === 'rejected') throw Object.assign(new Error('Оператор: по документу направлен отказ'), { statusCode: 409 });
      if (d.steps.includes(step)) return { status: d.status, receipts: [receipt('duplicate', `Титул ${step} уже получен оператором`)] };
      if (kind === 'etrn') {
        const expected = ETRN_ORDER[d.steps.length];
        if (step !== expected) throw Object.assign(new Error(`Оператор: ожидается титул ${expected}, получен ${step}`), { statusCode: 409 });
      }
      d.steps.push(step);
      const out = [];
      if (kind === 'etrn') {
        out.push(receipt('signed_title', `Титул ${step} подписан, хэш ${signedHash.slice(0, 12)}…`));
        out.push(receipt('gis_epd', `Титул ${step} передан в ГИС ЭПД, присвоен идентификатор ${providerDocId}-${step}`));
        if (step === 'T1') out.push(receipt('delivered', 'Накладная доставлена перевозчику (извещение о получении)'));
        if (step === 'T4') out.push(receipt('completed', 'Перевозка завершена: все обязательные титулы получены ГИС ЭПД'));
        d.status = step === 'T4' ? 'completed' : `title_${step}`;
      } else {
        out.push(receipt('signed', `Подпись ${step} получена оператором ЭДО, документ ${sha256.slice(0, 12)}…`));
        d.status = `signed_${step}`;
      }
      d.receipts.push(...out);
      return { status: d.status, receipts: out };
    },

    async reject({ providerDocId, kind, step, reason, knownSteps = [] }) {
      guard();
      const d = restore(providerDocId, kind, knownSteps);
      d.status = 'rejected';
      const out = [receipt('rejected', `Отказ по титулу ${step}: ${reason || 'без причины'} (уведомление об уточнении направлено отправителю)`)];
      d.receipts.push(...out);
      return { status: d.status, receipts: out };
    },

    async getStatus(providerDocId) {
      const d = docs.get(providerDocId);
      if (!d) return { status: 'unknown', steps: [], receipts: [] };
      return { status: d.status, steps: d.steps.slice(), receipts: d.receipts.slice() };
    },
  };
}
