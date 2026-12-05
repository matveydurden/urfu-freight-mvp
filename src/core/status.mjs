// Конечный автомат статусов рейса (ТЗ 3.3). Чистые функции — без БД, покрыты юнит-тестами.
// Роль 'system' — внутренние вызовы модулей (платёжный сервис, геозоны, автоакцепт).

export const STATUSES = ['created', 'reserved', 'assigned', 'loading', 'in_transit', 'unloaded', 'paid', 'dispute', 'cancelled'];

export const STATUS_LABELS = {
  created: 'Создана',
  reserved: 'Резерв денег',
  assigned: 'Водитель назначен',
  loading: 'На погрузке',
  in_transit: 'В пути',
  unloaded: 'Выгружен',
  paid: 'Оплачено',
  dispute: 'Спор',
  cancelled: 'Отменена',
};

// from -> to -> роли, которым разрешён переход
export const TRANSITIONS = {
  created: { reserved: ['system'], cancelled: ['customer', 'admin'] }, // резерв делает только платёжный модуль (system)
  reserved: { assigned: ['carrier', 'system'], cancelled: ['customer', 'admin', 'system'] },
  assigned: { loading: ['carrier', 'system'], cancelled: ['admin'] },
  loading: { in_transit: ['carrier', 'system'], dispute: ['customer', 'carrier', 'admin'] },
  in_transit: { unloaded: ['carrier', 'system'], dispute: ['customer', 'carrier', 'admin'] },
  unloaded: { paid: ['system', 'admin'], dispute: ['customer', 'carrier', 'admin'] }, // приёмка заказчика — через payments (POST /api/payments/orders/:id/accept), «Оплачено» ставит платёжный модуль после проводки банка
  dispute: { paid: ['admin', 'system'], cancelled: ['admin'], unloaded: ['admin'] },
  paid: {},
  cancelled: {},
};

// Поле-таймстемп, которое ставится при входе в статус
export const STATUS_TIMESTAMP = {
  reserved: 'reserved_at',
  assigned: 'assigned_at',
  loading: 'loading_started_at',
  in_transit: 'loaded_at',
  unloaded: 'unloaded_at',
  paid: 'paid_at',
  cancelled: 'cancelled_at',
};

export const FINAL_STATUSES = new Set(['paid', 'cancelled']);

export function allowedNext(from, role) {
  const t = TRANSITIONS[from] || {};
  return Object.keys(t).filter((to) => !role || t[to].includes(role));
}

/** Проверка перехода: { ok: true } или { ok: false, code: 409|403, error } */
export function checkTransition(from, to, role) {
  if (!STATUSES.includes(to)) return { ok: false, code: 400, error: `Неизвестный статус: ${to}` };
  const t = TRANSITIONS[from];
  if (!t) return { ok: false, code: 409, error: `Неизвестный текущий статус: ${from}` };
  if (!t[to]) {
    return { ok: false, code: 409, error: `Недопустимый переход «${STATUS_LABELS[from]}» → «${STATUS_LABELS[to]}»` };
  }
  if (role && !t[to].includes(role)) {
    return { ok: false, code: 403, error: `Роль «${role}» не может перевести рейс в «${STATUS_LABELS[to]}»` };
  }
  return { ok: true };
}

export function assertTransition(from, to, role) {
  const r = checkTransition(from, to, role);
  if (!r.ok) throw Object.assign(new Error(r.error), { statusCode: r.code });
}
