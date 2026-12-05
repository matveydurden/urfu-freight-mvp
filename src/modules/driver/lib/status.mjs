// Единый язык статусов рейса (контракт): Создана → Резерв денег → Водитель назначен →
// На погрузке → В пути → Выгружен → Оплачено / Спор.
// «Принять» — не статус, а отметка водителя accepted_at внутри «Водитель назначен».

export const STATUS = Object.freeze({
  created: 'Создана',
  reserved: 'Резерв денег',
  assigned: 'Водитель назначен',
  loading: 'На погрузке',
  in_transit: 'В пути',
  unloaded: 'Выгружен',
  paid: 'Оплачено',
  dispute: 'Спор',
  cancelled: 'Отменена', // расширение ядра
});

const LABEL_TO_CODE = Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [v, k]));

/** Принимает код или русскую метку, возвращает код (или null). */
export function normalizeStatus(value) {
  if (!value) return null;
  if (STATUS[value]) return value;
  return LABEL_TO_CODE[value] || null;
}

// Действия водителя: кнопка → требуемый статус → новый статус.
// «Принять»: по автомату ядра перевозчик сам переводит «Резерв денег» → «Водитель назначен»;
// если рейс назначен системой (уже «Водитель назначен»), принятие — только отметка accepted_at.
export const DRIVER_ACTIONS = Object.freeze({
  accept: { label: 'Принять рейс', from: 'reserved', to: 'assigned', needsAccepted: false },
  arrive_loading: { label: 'На погрузке', from: 'assigned', to: 'loading', needsAccepted: true },
  depart: { label: 'В пути', from: 'loading', to: 'in_transit', needsAccepted: true },
  unload: { label: 'Выгружен', from: 'in_transit', to: 'unloaded', needsAccepted: true },
});

const ORDER = ['created', 'reserved', 'assigned', 'loading', 'in_transit', 'unloaded', 'paid'];

/**
 * Проверка перехода. Возвращает { ok:true, to, setAccepted? } либо { ok:false, code, message }.
 * code: unknown_action | already_done (действие уже применено — клиент считает его выполненным) |
 *       not_accepted | invalid_transition | closed
 */
export function checkTransition(order, action) {
  const a = DRIVER_ACTIONS[action];
  if (!a) return { ok: false, code: 'unknown_action', message: `Неизвестное действие: ${action}` };
  const status = normalizeStatus(order.status);
  if (status === 'dispute' || status === 'paid' || status === 'cancelled') {
    return { ok: false, code: 'closed', message: `Рейс в статусе «${STATUS[status]}», действия водителя недоступны` };
  }
  if (action === 'accept') {
    if (status === 'reserved') return { ok: true, to: 'assigned', setAccepted: true };
    if (status === 'assigned') {
      if (order.acceptedAt) return { ok: false, code: 'already_done', message: 'Рейс уже принят' };
      return { ok: true, to: 'assigned', setAccepted: true };
    }
    if (ORDER.indexOf(status) > ORDER.indexOf('assigned')) return { ok: false, code: 'already_done', message: 'Рейс уже принят' };
    return { ok: false, code: 'invalid_transition', message: `Принять можно рейс с зарезервированной оплатой (сейчас «${STATUS[status] || order.status}»)` };
  }
  if (ORDER.indexOf(status) >= ORDER.indexOf(a.to)) {
    return { ok: false, code: 'already_done', message: `Рейс уже в статусе «${STATUS[status]}»` };
  }
  if (status !== a.from) {
    return { ok: false, code: 'invalid_transition', message: `Из «${STATUS[status] || order.status}» нельзя перейти в «${STATUS[a.to]}»` };
  }
  if (a.needsAccepted && !order.acceptedAt) {
    return { ok: false, code: 'not_accepted', message: 'Сначала примите рейс' };
  }
  return { ok: true, to: a.to };
}

/** Какие кнопки показать водителю сейчас. */
export function availableActions(order) {
  return Object.keys(DRIVER_ACTIONS).filter((a) => checkTransition(order, a).ok);
}
