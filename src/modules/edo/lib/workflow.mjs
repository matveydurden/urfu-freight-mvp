// Жизненный цикл документов рейса: последовательные шаги подписи по ролям (чистые функции, без БД).
//
// ЭТрН — титулы (формулировка ТЗ модуля 4):
//   Т1 — грузоотправитель (заказчик) формирует и подписывает накладную;
//   Т2 — перевозчик: груз принят к перевозке;
//   Т3 — перевозчик: прибытие / выгрузка (сдача груза);
//   Т4 — грузополучатель: получение и подтверждение (в MVP подписывает заказчик за получателя).
// Отказ (уведомление об уточнении) может отправить сторона следующего титула; исправление —
// автор документа (роль первого шага) или админ: создаётся новая версия vN+1, старая — «Заменён».

export const KINDS = {
  contract: {
    title: 'Договор-заявка',
    ext: 'pdf',
    steps: [
      { code: 'customer', role: 'customer', label: 'Заказчик' },
      { code: 'carrier', role: 'carrier', label: 'Перевозчик' },
    ],
  },
  etrn: {
    title: 'ЭТрН',
    ext: 'xml',
    steps: [
      { code: 'T1', role: 'customer', label: 'Т1 Грузоотправитель', status: 'sent', statusLabel: 'Т1: направлена перевозчику' },
      { code: 'T2', role: 'carrier', label: 'Т2 Принятие к перевозке', status: 'accepted', statusLabel: 'Т2: груз принят к перевозке' },
      { code: 'T3', role: 'carrier', label: 'Т3 Прибытие / выгрузка', status: 'arrived', statusLabel: 'Т3: груз доставлен, выгружен' },
      { code: 'T4', role: 'customer', label: 'Т4 Получение / подтверждение', status: 'signed', statusLabel: 'Т4: получение подтверждено' },
    ],
  },
  upd: {
    title: 'УПД',
    ext: 'pdf',
    steps: [
      { code: 'seller', role: 'carrier', label: 'Продавец (перевозчик)' },
      { code: 'buyer', role: 'customer', label: 'Покупатель (заказчик)' },
    ],
  },
  invoice: {
    title: 'Счёт на оплату',
    ext: 'pdf',
    steps: [{ code: 'issuer', role: 'carrier', label: 'Перевозчик выставил' }],
  },
  agent_report: {
    title: 'Отчёт агента',
    ext: 'pdf',
    steps: [
      { code: 'agent', role: 'admin', label: 'Агент (платформа)' },
      { code: 'principal', role: 'customer', label: 'Принципал (заказчик)' },
    ],
  },
  weigh_photo: { title: 'Фото весовой', ext: 'jpg', steps: [] },
};

export const GENERATED_KINDS = ['contract', 'etrn', 'upd', 'invoice', 'agent_report'];

export const STATUS_LABELS = {
  draft: 'Черновик',
  sent: 'Отправлен',
  partially_signed: 'Подписан частично',
  accepted: 'Принят к перевозке',
  arrived: 'Груз доставлен',
  signed: 'Подписан всеми',
  rejected: 'Отказ / уточнение',
  superseded: 'Заменён новой версией',
  uploaded: 'Загружен',
  manual: 'Ручной режим (fallback)',
};

export class WorkflowError extends Error {
  constructor(code, message) {
    super(message);
    this.statusCode = code;
  }
}

export function stepsOf(kind) {
  return KINDS[kind]?.steps || [];
}

/** Подписанные коды шагов в порядке шагов */
export function signedCodes(kind, signatures = []) {
  const have = new Set(signatures.map((s) => s.step));
  return stepsOf(kind).filter((s) => have.has(s.code)).map((s) => s.code);
}

export function nextStep(kind, signatures = []) {
  const done = new Set(signatures.map((s) => s.step));
  return stepsOf(kind).find((s) => !done.has(s.code)) || null;
}

/** Статус документа после набора подписей (без учёта отказа/замены) */
export function statusAfter(kind, signatures = []) {
  const steps = stepsOf(kind);
  if (!steps.length) return 'uploaded';
  const n = signedCodes(kind, signatures).length;
  if (n === 0) return 'draft';
  if (n === steps.length) return 'signed';
  const last = steps[n - 1];
  if (last.status) return last.status;
  return 'partially_signed';
}

const TERMINAL = new Set(['superseded', 'manual']);

/**
 * Проверка: может ли роль подписать шаг. Шаги строго по порядку.
 * @returns шаг, который будет подписан
 */
export function assertCanSign(doc, signatures, role, stepCode) {
  if (TERMINAL.has(doc.status)) throw new WorkflowError(409, `Документ в статусе «${STATUS_LABELS[doc.status]}» — подпись невозможна`);
  if (doc.status === 'rejected') throw new WorkflowError(409, 'По документу направлен отказ — нужно исправление (новая версия)');
  const steps = stepsOf(doc.kind);
  if (!steps.length) throw new WorkflowError(409, 'Этот документ не подписывается');
  const next = nextStep(doc.kind, signatures);
  if (!next) throw new WorkflowError(409, 'Документ уже подписан всеми сторонами');
  if (stepCode && stepCode !== next.code) {
    const asked = steps.find((s) => s.code === stepCode);
    if (!asked) throw new WorkflowError(400, `Неизвестный шаг подписи: ${stepCode}`);
    if (signatures.some((s) => s.step === stepCode)) throw new WorkflowError(409, `${asked.label}: уже подписано`);
    throw new WorkflowError(409, `Нельзя подписать «${asked.label}» раньше «${next.label}»`);
  }
  if (next.role !== role) throw new WorkflowError(403, `«${next.label}» подписывает роль ${roleLabel(next.role)}`);
  return next;
}

/** Отказ: сторона следующего шага (не автор документа) */
export function assertCanReject(doc, signatures, role) {
  if (TERMINAL.has(doc.status) || doc.status === 'rejected') throw new WorkflowError(409, `Документ в статусе «${STATUS_LABELS[doc.status]}»`);
  const steps = stepsOf(doc.kind);
  const next = nextStep(doc.kind, signatures);
  if (!next) throw new WorkflowError(409, 'Документ подписан всеми — отказ невозможен, используйте исправление');
  if (next === steps[0]) throw new WorkflowError(409, 'Документ ещё не направлен (нет подписи автора)');
  if (next.role !== role && role !== 'admin') throw new WorkflowError(403, `Отказ по шагу «${next.label}» может направить роль ${roleLabel(next.role)}`);
  return next;
}

/** Исправление: автор (роль первого шага) или админ */
export function assertCanCorrect(doc, role) {
  if (TERMINAL.has(doc.status)) throw new WorkflowError(409, `Версия в статусе «${STATUS_LABELS[doc.status]}» — исправлять нужно актуальную версию`);
  const first = stepsOf(doc.kind)[0];
  if (!first) throw new WorkflowError(409, 'Документ не подлежит исправлению — загрузите новый файл');
  if (role !== first.role && role !== 'admin') throw new WorkflowError(403, `Исправление делает автор документа (${roleLabel(first.role)}) или админ`);
  return true;
}

export function roleLabel(role) {
  return { customer: '«Заказчик»', carrier: '«Перевозчик»', admin: '«Админ»', observer: '«Наблюдатель»' }[role] || role;
}

/** Сводка подписей по ролям для карточки */
export function signatureSummary(kind, signatures = []) {
  const byStep = new Map(signatures.map((s) => [s.step, s]));
  const next = nextStep(kind, signatures);
  return stepsOf(kind).map((s) => {
    const sig = byStep.get(s.code);
    return {
      step: s.code,
      label: s.label,
      role: s.role,
      signed: !!sig,
      signed_at: sig?.signed_at || null,
      signed_hash: sig?.signed_hash || null,
      certificate: sig?.certificate ? { serial: sig.certificate.serial, owner: sig.certificate.subject_short, valid_to: sig.certificate.valid_to } : null,
      next: next?.code === s.code,
    };
  });
}
