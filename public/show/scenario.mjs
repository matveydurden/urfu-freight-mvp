// Сквозной сценарий рейса на настоящем API. Один модуль для «Показа» (браузер) и для npm run acceptance (Node).
// createScenario({ http, loginAs, sandbox, makePhoto, timeMode }) → { init, steps, snapshot, final, flows }
//   http(method, path, body, role, headers?) → JSON | ArrayBuffer (бросает Error со .status при ошибке)
//   loginAs(role, userId?) → user (сценарий хранит токены сам внутри http)
// Время: события телефона водителя (GPS, фото, статусы) несут таймстемп устройства. Чтобы не ждать 5 часов,
// трек стоянки в геозоне присылается «задним числом» (как доотправка из офлайн-очереди); в acceptance
// дополнительно проверяется сдвиг часов сервера (/api/dev/clock) для автоакцепта и сбоя > 4 ч.

export const IDS = {
  customer: '00000000-0000-4000-8000-0000000000c1',
  carrier: '00000000-0000-4000-8000-0000000000d1', // ИП Сафонов (вымышл.), шаланда 13,6 м
  admin: '00000000-0000-4000-8000-0000000000a1',
  observer: '00000000-0000-4000-8000-0000000000b1',
};

export const ROLES_CAST = {
  customer: { name: 'Ольга', role: 'Заказчик', org: 'УралМеталлТорг', ini: 'О' },
  carrier: { name: 'Илья', role: 'Водитель', org: 'ИП Сафонов', ini: 'И' },
  bank: { name: 'Номинальный счёт', role: 'Банк', org: 'ст. 860.1 ГК РФ', ini: '₽' },
  observer: { name: 'Павел', role: 'Наблюдатель', org: 'узел банка в DLT', ini: 'П' },
};

const ROUTE = { from: 'Екатеринбург', to: 'Челябинск', metal: 'rebar', weight: 20 };
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rub = (kop) => (kop === null || kop === undefined ? '—' : `${Math.round(Number(kop) / 100).toLocaleString('ru-RU')} ₽`);
const hm = (min) => { const m = Math.max(0, Math.round(Number(min) || 0)); return `${Math.floor(m / 60)} ч ${String(m % 60).padStart(2, '0')} мин`; };
const short = (h, n = 10) => (h ? `${String(h).slice(0, n)}…` : '—');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmEkb = (iso) => (iso ? new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Yekaterinburg' }) : '—');

/** UUID v4 без crypto.randomUUID (его нет в браузере по http:// на внешнем IP). */
export function uuid() {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Минимальный валидный JPEG (1×1) — «чек весовой» для Node; в браузере «Показ» рисует снимок на canvas.
export const TINY_JPEG_B64 = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

/** Уникальный JPEG: к минимальному файлу дописываются случайные байты после EOI (каждое фото — свой SHA-256). */
export function uniqueJpeg() {
  const bin = atob(TINY_JPEG_B64);
  const extra = new Uint8Array(16);
  globalThis.crypto.getRandomValues(extra);
  return btoa(bin + String.fromCharCode(...extra));
}

/** Точки GPS: стоянка в геозоне [startMs, startMs+dwellMin] с шагом 10 мин + выезд за радиус. */
export function zoneVisit(center, startMs, dwellMin, { stepMin = 10, exit = true } = {}) {
  const pts = [];
  for (let m = 0; m <= dwellMin; m += stepMin) {
    pts.push({ client_event_id: uuid(), lat: center.lat + ((m % 3) - 1) * 0.0004, lon: center.lon + ((m % 2) - 0.5) * 0.0005, accuracy: 12, captured_at: new Date(startMs + m * 60e3).toISOString() });
  }
  if (dwellMin % stepMin) pts.push({ client_event_id: uuid(), lat: center.lat, lon: center.lon, accuracy: 12, captured_at: new Date(startMs + dwellMin * 60e3).toISOString() });
  if (exit) pts.push({ client_event_id: uuid(), lat: center.lat + 0.03, lon: center.lon + 0.03, accuracy: 15, captured_at: new Date(startMs + (dwellMin + 4) * 60e3).toISOString() });
  return pts;
}

export function createScenario({ http, loginAs, sandbox = null, makePhoto = null, nowMs = () => Date.now() }) {
  const st = { order: null, quote: null, candidates: [], pick: null, draftStartedAt: null, reserveKey: null, replay: null, deny: null, offline: null, timeline: {}, fallback: null, users: {}, zip: null };
  const api = (m, p, b, role, h) => http(m, p, b, role, h);

  async function edoCard(role = 'customer') { return api('GET', `/api/edo/orders/${st.order.id}`, null, role); }
  async function waitDocs(kinds, timeoutMs = 8000) {
    const t0 = Date.now();
    for (;;) {
      const c = await edoCard();
      const have = new Set(c.documents.filter((d) => !d.missing && d.id).map((d) => d.kind));
      if (kinds.every((k) => have.has(k))) return c;
      if (Date.now() - t0 > timeoutMs) {
        await api('POST', `/api/edo/orders/${st.order.id}/generate`, { kinds }, 'customer').catch(() => {});
        const c2 = await edoCard();
        return c2;
      }
      await sleep(250);
    }
  }
  /** Подписать все доступные роли шаги документов kinds (до упора). */
  async function signAll(role, kinds, { steps = null } = {}) {
    const signed = [];
    for (let guard = 0; guard < 10; guard++) {
      const c = await edoCard(role);
      const todo = c.documents.filter((d) => kinds.includes(d.kind) && d.id && !d.superseded_by && (d.actions?.can_sign ?? d.can_sign) && (!steps || steps.includes(d.next_step?.code)));
      if (!todo.length) break;
      for (const d of todo) {
        const r = await api('POST', `/api/edo/documents/${d.id}/sign`, { payload: d.kind === 'etrn' ? { weight_t: ROUTE.weight, seals: ['ПЛ-000184'] } : {} }, role);
        signed.push(`${d.kind_title || d.kind}: ${d.next_step?.label || r?.step || 'подпись'}`);
      }
    }
    return signed;
  }
  async function driverStatus(action, capturedAtMs) {
    return api('POST', `/api/driver/orders/${st.order.id}/status`, { action, client_event_id: uuid(), captured_at: new Date(capturedAtMs ?? nowMs()).toISOString() }, 'carrier');
  }
  async function gps(points) {
    return api('POST', `/api/driver/orders/${st.order.id}/telemetry`, { points }, 'carrier');
  }
  async function waitStatus(target, role = 'customer', timeoutMs = 8000) {
    const t0 = Date.now();
    for (;;) {
      const { order } = await api('GET', `/api/orders/${st.order.id}`, null, role);
      st.order = { ...st.order, ...order };
      if ([].concat(target).includes(order.status)) return order;
      if (Date.now() - t0 > timeoutMs) return order;
      await sleep(250);
    }
  }

  // ------------------------------------------------------------------ шаги
  const steps = [
    {
      dot: 'Вилка', actor: 'customer', press: 'Рассчитать вилку', btn: 'Заказчик считает вилку цены', timerStart: true,
      run: async () => {
        st.draftStartedAt = new Date().toISOString();
        st.quote = await api('POST', '/api/pricing/quote', { from_city: ROUTE.from, to_city: ROUTE.to, metal: ROUTE.metal, weight_t: ROUTE.weight }, 'customer');
        return st.quote;
      },
      why: (q) => `Маршрут ${q.route.distance_km} км, арматура 11,7 м → нужна машина от ${String(q.spec.length_m).replace('.', ',')} м. Справочник ставок даёт вилку ${rub(q.price_min_kop)} – ${rub(q.price_max_kop)}, рекомендовано ${rub(q.recommended_kop)}. Комиссия «Старт» — 3%, водителю 0 ₽.`,
    },
    {
      dot: 'Водитель', actor: 'customer', press: 'Выбрать водителя', btn: 'Заказчик выбирает водителя', timerStop: true,
      run: async () => {
        const m = await api('POST', '/api/pricing/match', { from_city: ROUTE.from, to_city: ROUTE.to, metal: ROUTE.metal, weight_t: ROUTE.weight, limit: 30 }, 'customer');
        st.candidates = m.candidates || [];
        st.pick = st.candidates.find((c) => c.vehicle?.driver_user_id === IDS.carrier) || st.candidates[0];
        if (!st.pick) throw new Error('Нет подходящих водителей в каталоге');
        const r = await api('POST', '/api/orders', {
          fromCity: ROUTE.from, toCity: ROUTE.to, metalType: ROUTE.metal, weightT: ROUTE.weight,
          driverUserId: st.pick.vehicle.driver_user_id, vehicleId: st.pick.vehicle.id,
          freight_kop: st.quote.recommended_kop, draftStartedAt: st.draftStartedAt, sandbox,
        }, 'customer');
        st.order = r.order;
        st.orderCreatedMs = Date.now();
        return r.order;
      },
      why: (o) => `Заявка ${o.number} создана с водителем: ${st.candidates.length} перевозчиков прошли фильтр по региону, кузову, длине и тоннажу; в каталоге только те, кто дал согласие 152-ФЗ и прошёл проверку ИНН и СТС. Таймер — от первого клика до выбора.`,
    },
    {
      dot: 'Резерв', actor: 'customer', press: 'Зарезервировать 100%', btn: 'Резерв на номинальном счёте',
      run: async () => {
        st.reserveKey = `show-reserve-${st.order.id}`;
        const r1 = await api('POST', `/api/payments/orders/${st.order.id}/reserve`, {}, 'customer', { 'Idempotency-Key': st.reserveKey });
        const r2 = await api('POST', `/api/payments/orders/${st.order.id}/reserve`, {}, 'customer', { 'Idempotency-Key': st.reserveKey });
        st.replay = { first: r1.reserve?.operationId, second: r2.reserve?.operationId, hold: r1.reserve?.holdKop };
        await waitStatus('reserved');
        return r1;
      },
      why: (r) => `Банк удержал ${rub(r.reserve?.holdKop)} (фрахт + комиссия) на номинальном счёте. Кнопку нажали дважды с одним idempotency_key — операция одна (${st.replay.first} = ${st.replay.second}), второго списания нет.`,
    },
    {
      dot: 'Принять', actor: 'carrier', press: 'Принять рейс', btn: 'Водитель принимает рейс',
      run: async () => { const r = await driverStatus('accept'); await waitStatus('assigned'); await waitDocs(['contract', 'etrn']); return r; },
      why: 'Деньги уже на счёте — водитель принимает рейс в приложении. Платформа сама сформировала договор-заявку и ЭТрН, заказчику пришло уведомление в Telegram.',
    },
    {
      dot: 'Права', actor: 'carrier', press: 'Скачать пакет 115-ФЗ', btn: 'Водитель пробует скачать чужой пакет', deny: true,
      run: async () => {
        try { await api('GET', `/api/edo/orders/${st.order.id}/package.zip`, null, 'carrier'); st.deny = { role: 'carrier', text: 'неожиданно разрешено' }; } catch (e) { st.deny = { role: 'carrier', text: e.message, status: e.status }; }
        return st.deny;
      },
      why: (d) => `Сервер ответил ${d.status || ''}: пакет для 115-ФЗ скачивают заказчик и арбитр. Права проверяются на сервере по сессии — не кнопками интерфейса.`,
    },
    {
      dot: 'Погрузка', actor: 'carrier', press: 'Въехал на склад', btn: 'Геозона погрузки',
      run: async () => {
        st.deny = null;
        const now = nowMs();
        const from = { lat: st.order.from_lat, lon: st.order.from_lon };
        st.timeline.loadStart = now - (5 * 60 + 25) * 60e3; // въезд 5 ч 25 мин назад
        st.timeline.loadDwell = 310; // стоянка 5 ч 10 мин > норматива 4 ч
        await driverStatus('arrive_loading');
        await gps(zoneVisit(from, st.timeline.loadStart, st.timeline.loadDwell, { exit: false }));
        return null;
      },
      why: 'Телефон водителя въехал в геозону склада (радиус 500 м) — статус «На погрузке» и таймер простоя запустились сами. Склад тянет: трек показывает уже 5 часов стоянки.',
    },
    {
      dot: 'Офлайн', actor: 'carrier', press: 'Фото весовой без сети', btn: 'Фото весовой без связи',
      run: async () => {
        const capturedAt = new Date(nowMs() - 7 * 60e3).toISOString(); // снято 7 минут назад, без сети
        const id = uuid();
        const photo = makePhoto ? await makePhoto() : uniqueJpeg();
        const item = { id, kind: 'photo', orderId: st.order.id, capturedAt, payload: { kind: 'weigh', filename: 'ves-chek.jpg', content_type: 'image/jpeg', data_base64: photo } };
        const r1 = await api('POST', '/api/driver/sync', { items: [item] }, 'carrier');
        const r2 = await api('POST', '/api/driver/sync', { items: [item] }, 'carrier'); // повтор из очереди — не дублируется
        const res1 = (r1.results || [])[0] || {};
        if (res1.result && !['ok', 'duplicate'].includes(res1.result)) throw new Error(`фото не принято: ${res1.message || res1.code}`);
        st.offline = { capturedAt, first: r1, second: r2, receivedAt: new Date().toISOString() };
        return st.offline;
      },
      why: (o) => `На складе нет связи: фото чека весовой легло в очередь IndexedDB со временем съёмки ${tmEkb(o.capturedAt)}. Сеть появилась — очередь доотправилась, сервер сохранил исходный таймстемп; повтор той же записи не создал дубль.`,
    },
    {
      dot: 'ЭТрН Т1–Т2', actor: 'customer', press: 'Подписать Т1', btn: 'Подписи ЭТрН при погрузке',
      run: async () => {
        const a = await signAll('customer', ['contract', 'etrn'], { steps: ['customer', 'T1'] });
        const b = await signAll('carrier', ['contract', 'etrn'], { steps: ['carrier', 'T2'] });
        return [...a, ...b];
      },
      why: 'Грузоотправитель подписал титул Т1, перевозчик — Т2 (приём груза к перевозке). Подпись — имитация УКЭП через интерфейс провайдера; документы ушли оператору ЭПД (мок Контур.Логистики).',
    },
    {
      dot: 'В пути', actor: 'carrier', press: 'Выехал', btn: 'Водитель выезжает',
      run: async () => {
        const from = { lat: st.order.from_lat, lon: st.order.from_lon };
        const exitMs = st.timeline.loadStart + (st.timeline.loadDwell + 4) * 60e3;
        await gps([{ client_event_id: uuid(), lat: from.lat + 0.03, lon: from.lon + 0.03, accuracy: 15, captured_at: new Date(exitMs).toISOString() }]);
        await driverStatus('depart');
        await waitStatus('in_transit');
        return null;
      },
      why: (_, s) => `Машина вышла из геозоны: стоянка ${hm(st.timeline.loadDwell)}, норматив 4 ч, сверх — ${hm(s?.downtime?.billable || 70)}. ${rub(s?.downtime?.kop)} автоматически добавлено к сумме рейса.`,
    },
    {
      dot: 'Выгрузка', actor: 'carrier', press: 'Выгружен', btn: 'Выгрузка в Челябинске',
      run: async () => {
        const to = { lat: st.order.to_lat, lon: st.order.to_lon };
        await gps(zoneVisit(to, nowMs() - 95 * 60e3, 80));
        await driverStatus('unload');
        await waitStatus('unloaded');
        await waitDocs(['upd']);
        const signed = await signAll('carrier', ['etrn', 'upd', 'invoice']);
        return signed;
      },
      why: 'Выгрузили за 1 ч 20 мин — в пределах норматива. Водитель подписал Т3 (прибытие и выдача груза) и УПД как продавец; платформа сформировала счёт и отчёт агента.',
    },
    {
      dot: 'Т4 и УПД', actor: 'customer', press: 'Подписать Т4 и УПД', btn: 'Заказчик подписывает Т4 и УПД',
      run: async () => {
        const s = await signAll('customer', ['etrn', 'upd', 'agent_report']);
        await signAll('admin', ['agent_report']).catch(() => []);
        await signAll('customer', ['agent_report']).catch(() => []);
        return s;
      },
      why: 'Т4 подписан — перевозка завершена у оператора ЭПД. Хэши ЭТрН, УПД и фото весовой ушли в реестр DLT; смарт-контракт проверил хэши и формулу «фрахт + простой − штраф» и выдал сигнал PaymentAuthorized.',
    },
    {
      dot: 'Расщепление', actor: 'customer', press: 'Принять рейс', btn: 'Приёмка → расщепление',
      run: async () => {
        await api('POST', `/api/payments/orders/${st.order.id}/accept`, {}, 'customer', { 'Idempotency-Key': `show-accept-${st.order.id}` });
        const o = await waitStatus('paid', 'customer', 10000);
        return o;
      },
      why: (o) => (o.status === 'paid'
        ? 'Рейс принят. Банк расщепил деньги: перевозчику — на расчётный счёт ИП, комиссия — на р/с ООО. Выплата на карту физлица запрещена правилами получателя.'
        : `Приёмка отправлена, рейс в статусе «${o.statusLabel}»: ждём сигнал смарт-контракта и банк.`),
    },
    {
      dot: 'Реестр', actor: 'observer', press: 'Сверить реестр', btn: 'Банк-наблюдатель сверяет реестр',
      run: async () => {
        st.integrity = await api('GET', '/api/dlt/integrity', null, 'observer');
        return st.integrity;
      },
      why: (r) => `Узел наблюдателя хранит свою копию цепочки: ${r?.ok === false ? 'обнаружено расхождение!' : 'все блоки совпадают, подписи платформы верны'}. В записях — только order_id, хэши, время, минуты простоя, суммы и статус: ни ФИО, ни ИНН, ни госномеров.`,
    },
    {
      dot: 'Сбой 4 ч', actor: 'admin', press: 'Закрыть вручную', btn: 'Сбой банка > 4 ч: ручное закрытие', deny: false,
      run: async () => { st.fallback = await flows.fallbackClose(); return st.fallback; },
      why: (f) => (f?.ok ? `Банк не отвечал ${hm(f.outageMinutes)}. Арбитр включил ручной режим и закрыл второй рейс ${f.number}: комиссия платформы автоматически 0%, выплата — платёжкой из банк-клиента, всё в журнале.` : `Ручное закрытие не выполнено: ${f?.error || 'нет данных'}`),
    },
  ];

  // ------------------------------------------------------------------ отдельные потоки (используются и acceptance)
  const flows = {
    /** Второй рейс до «Выгружен» (быстро, без подписей) — для сценария сбоя. */
    async quickOrderToUnloaded({ dwell = 60 } = {}) {
      const saved = st.order;
      const r = await api('POST', '/api/orders', { fromCity: 'Нижний Тагил', toCity: 'Екатеринбург', metalType: 'sheet', weightT: 10, driverUserId: IDS.carrier, vehicleId: '00000000-0000-4000-8000-0000000000e1', sandbox }, 'customer');
      st.order = r.order;
      try {
        await api('POST', `/api/payments/orders/${st.order.id}/reserve`, {}, 'customer', { 'Idempotency-Key': `show-reserve-${st.order.id}` });
        await waitStatus('reserved');
        await driverStatus('accept'); await waitStatus('assigned');
        const from = { lat: st.order.from_lat, lon: st.order.from_lon };
        const to = { lat: st.order.to_lat, lon: st.order.to_lon };
        await driverStatus('arrive_loading');
        await gps(zoneVisit(from, nowMs() - 3 * 3600e3, dwell));
        await driverStatus('depart'); await waitStatus('in_transit');
        await gps(zoneVisit(to, nowMs() - 50 * 60e3, 40));
        await driverStatus('unload');
        return await waitStatus('unloaded');
      } finally { st.second = st.order; st.order = saved; }
    },
    /** Сбой API банка > 4 ч → рубильник → ручное закрытие с комиссией 0% → выключить рубильник и сбой. */
    async fallbackClose() {
      const o2 = await flows.quickOrderToUnloaded();
      const out = { number: o2.number, orderId: o2.id };
      try {
        const early = await api('POST', '/api/payments/fallback', { active: true, reason: 'проверка: сбой ещё не 4 ч' }, 'admin').then(() => 'allowed', (e) => e.message);
        await api('POST', '/api/payments/mock/outage', { down: true }, 'admin');
        out.earlyAttempt = early;
        await api('POST', '/api/payments/mock/outage', { down: true, backdateMinutes: 4 * 60 + 10 }, 'admin');
        await api('POST', '/api/payments/tick', {}, 'admin').catch(() => {});
        const bank = await api('GET', '/api/payments/bank', null, 'admin');
        out.outageMinutes = bank?.health?.outageMinutes ?? bank?.sla?.outageMinutes ?? 250;
        await api('POST', '/api/payments/fallback', { active: true, reason: 'Сбой API банка более 4 ч (демо)' }, 'admin');
        const closed = await api('POST', `/api/payments/orders/${o2.id}/manual-close`, { reason: 'Ручное закрытие арбитром при сбое банка > 4 ч' }, 'admin', { 'Idempotency-Key': `show-manual-${o2.id}` });
        out.closed = closed;
        const { order } = await api('GET', `/api/orders/${o2.id}`, null, 'admin');
        out.order = order;
        out.ok = order.status === 'paid' && order.closed_manually === true;
      } catch (e) {
        out.ok = false; out.error = e.message;
      } finally {
        await api('POST', '/api/payments/fallback', { active: false, reason: 'банк восстановлен' }, 'admin').catch(() => {});
        await api('POST', '/api/payments/mock/outage', { down: false }, 'admin').catch(() => {});
      }
      return out;
    },
  };

  // ------------------------------------------------------------------ снимок для панелей
  async function snapshot() {
    const s = { panels: {}, waits: {}, blocks: [], progress: 0, route: { from: ROUTE.from, to: ROUTE.to, fromNote: 'арматура 20 т', toNote: 'склад заказчика' }, deny: st.deny };
    if (!st.order) {
      s.panels.customer = [['Заявка', st.quote ? `вилка <strong>${rub(st.quote.price_min_kop)} – ${rub(st.quote.price_max_kop)}</strong><small>${esc(st.quote.route.distance_km)} км · ${esc(st.quote.spec.length_m)} м</small>` : 'черновик'], ['Тариф', 'Старт · 0 ₽ + 3%']];
      s.panels.carrier = [['Профиль', 'ИНН, СТС проверены<small>согласие 152-ФЗ дано</small>'], ['Рейс', 'ждёт предложений']];
      s.panels.bank = [['Счёт', 'номинальный, ст. 860.1 ГК'], ['Резерв', '—']];
      s.panels.observer = [['Реестр', 'узел наблюдателя'], ['Доступ', 'только чтение']];
      s.waits = { customer: 'Заказчик собирает заявку', carrier: 'Ждёт рейс', bank: 'Ждёт резерв', observer: 'Ждёт записей' };
      return s;
    }
    const id = st.order.id;
    const [ord, pay, edo, dlt, drv] = await Promise.all([
      api('GET', `/api/orders/${id}`, null, 'customer').then((r) => r.order).catch(() => st.order),
      api('GET', `/api/payments/orders/${id}`, null, 'customer').catch(() => null),
      api('GET', `/api/edo/orders/${id}`, null, 'customer').catch(() => null),
      api('GET', `/api/dlt/orders/${id}`, null, 'observer').catch(() => null),
      api('GET', `/api/driver/orders/${id}`, null, 'carrier').then((r) => r.order).catch(() => null),
    ]);
    st.order = { ...st.order, ...ord };
    const o = st.order;
    const docs = edo?.documents || [];
    const doc = (k) => docs.find((d) => d.kind === k && !d.missing);
    const etrn = doc('etrn');
    const upd = doc('upd');
    const dt = drv?.downtime || {};
    const billable = o.downtime_billable_minutes || dt.billableMinutes || dt.billable_minutes || 0;
    const downKop = o.downtime_kop || dt.amountKop || dt.amount_kop || 0;
    s.downtime = { billable, kop: downKop };
    const prog = { created: 0, reserved: 0, assigned: 0.02, loading: 0.04, in_transit: 0.5, unloaded: 1, paid: 1, dispute: 0.6 };
    s.progress = prog[o.status] ?? 0;
    s.route.fromNote = o.loaded_at ? `выехал ${tmEkb(o.loaded_at)}` : o.loading_started_at ? `на погрузке с ${tmEkb(o.loading_started_at)}` : 'арматура 20 т';
    s.route.toNote = o.unloaded_at ? `выгружен ${tmEkb(o.unloaded_at)}` : `${o.distance_km || ''} км`;
    const legs = pay?.legs || [];
    const leg = (k) => legs.find((l) => l.kind === k);
    const carrierLeg = leg('carrier') || legs.find((l) => /carrier/.test(l.kind));
    const platformLeg = leg('platform') || legs.find((l) => /platform|commission/.test(l.kind));
    const sigStr = (d) => (!d ? '<small>не сформирован</small>' : d.status === 'signed' ? '<span class="ok">подписан ✓</span>' : `${esc(d.status_label || d.status)}${d.next_step ? `<small>дальше: ${esc(d.next_step.label)}</small>` : ''}`);

    s.panels.customer = [
      ['Заявка', `<strong>${esc(o.number)}</strong> · ${esc(o.statusLabel)}<small>${rub(o.price_min_kop)} – ${rub(o.price_max_kop)}</small>`],
      ['Ставка', `<strong>${rub(o.freight_kop)}</strong>${downKop ? ` <em>+ ${rub(downKop)}</em><small>простой ${hm(billable)} сверх 4 ч</small>` : '<small>комиссия ' + rub(o.commission_kop) + '</small>'}`],
      ['ЭТрН', sigStr(etrn)],
      ['УПД', sigStr(upd)],
      ['115-ФЗ', o.status === 'paid' ? '<span class="ok">ZIP готов</span><small>документы + GPS + KYC</small>' : '<small>после подписей</small>'],
    ];
    const offline = st.offline;
    s.panels.carrier = [
      ['Рейс', `${esc(o.statusLabel)}${drv?.accepted_at || o.assigned_at ? '<small>принят в приложении</small>' : ''}`],
      ['Геозона', o.loading_started_at && !o.loaded_at ? '<strong>внутри склада</strong><small>таймер простоя идёт</small>' : o.loaded_at && !o.unloaded_at ? 'в пути' : o.unloaded_at ? 'выгружен' : '—', o.loading_started_at && !o.loaded_at ? 'warn' : ''],
      ['Простой', billable ? `<em>${hm(billable)}</em> сверх нормы<small>${rub(downKop)} к оплате</small>` : o.loading_started_at && !o.loaded_at ? `идёт: ${hm(st.timeline.loadDwell || 0)}<small>норматив 4 ч</small>` : '<small>норматив 4 ч на точку</small>'],
      ['Фото', offline ? `<span class="pn-on">● доставлено</span><small>снято ${tmEkb(offline.capturedAt)}, без сети</small>` : '<small>очередь пуста</small>'],
      ['Выплата', carrierLeg ? `<strong>${rub(carrierLeg.amountKop)}</strong><small>на р/с ИП · ${esc(carrierLeg.status)}</small>` : '<small>после выгрузки</small>'],
    ];
    s.panels.bank = [
      ['Резерв', pay?.heldKop ? `<strong>${rub(pay.heldKop)}</strong><small>фрахт + комиссия, ${esc(pay.statusLabel || pay.status)}</small>` : '—'],
      ['Ключ', st.replay ? `<code>${esc(short(legs.find((l) => l.kind === 'reserve')?.idempotencyKey || st.reserveKey, 22))}</code><small>повтор: та же операция ${esc(st.replay.second || '')}</small>` : '—'],
      ['Перевозчику', carrierLeg ? `<strong>${rub(carrierLeg.amountKop)}</strong><small>р/с 40802… (ИП)</small>` : '—'],
      ['Комиссия', platformLeg ? `<strong>${rub(platformLeg.amountKop)}</strong><small>р/с ООО 40702…</small>` : `<small>${rub(o.commission_kop)} по тарифу</small>`],
      ['Сбой', st.fallback ? (st.fallback.ok ? `<span class="bad">${hm(st.fallback.outageMinutes)}</span><small>${esc(st.fallback.number)} закрыт вручную, 0%</small>` : `<small>${esc(st.fallback.error || '')}</small>`) : '<small>API банка в норме</small>'],
    ];
    const state = dlt?.state || {};
    const blocks = dlt?.blocks || [];
    const auth = state.authorization;
    s.panels.observer = [
      ['Блоков', `<strong>${blocks.length}</strong> по рейсу<small>${blocks.length && blocks.every((b) => b.replica_match !== false) ? 'копия узла совпадает ✓' : 'ждём записей'}</small>`],
      ['Хэш ЭТрН', state.doc_hashes?.etrn ? `<code>${esc(short(state.doc_hashes.etrn, 16))}</code>` : '—'],
      ['Простой', state.billable_minutes != null ? `${state.billable_minutes} мин к оплате` : '—'],
      ['Контракт', auth ? '<span class="ok">PaymentAuthorized</span>' : dlt?.contract_preview?.ok ? 'готов к авторизации' : `<small>${esc((dlt?.contract_preview?.reasons || []).map((r) => r.code).slice(0, 2).join(', ') || '—')}</small>`],
      ['ПДн', st.integrity ? `<span class="ok">нет</span><small>целостность: ${st.integrity.ok === false ? 'нарушена' : 'ok'}</small>` : 'нет — только хэши'],
    ];
    s.blocks = blocks.slice(-14).map((b) => ({
      height: b.index, hash: b.hash, time: tmEkb(b.timestamp), endorsed: b.replica_match === true,
      role: { terms: 'customer', status: 'system', document: 'carrier', loading: 'carrier', unloading: 'carrier', doc_hash: 'carrier', demurrage: 'carrier', authorization: 'observer', settlement: 'bank', payment: 'bank' }[b.record?.kind] || 'system',
      title: blockTitle(b.record), sub: blockSub(b.record),
    }));
    s.waits = {
      customer: o.status === 'paid' ? 'Рейс закрыт' : 'Ждёт водителя и документы',
      carrier: o.status === 'paid' ? 'Деньги на р/с' : 'Едет по маршруту',
      bank: pay?.status === 'settled' ? 'Расщепление проведено' : 'Держит резерв',
      observer: auth ? 'Платёж авторизован' : 'Следит за хэшами',
    };
    return s;
  }

  function blockTitle(r = {}) {
    const k = r.kind;
    if (k === 'terms') return 'Условия рейса';
    if (k === 'status') return ({ created: 'Создана', reserved: 'Резерв денег', assigned: 'Водитель назначен', loading: 'На погрузке', in_transit: 'В пути', unloaded: 'Выгружен', paid: 'Оплачено', dispute: 'Спор', cancelled: 'Отменена' })[r.status] || 'Статус';
    if (k === 'document' || k === 'doc_hash') return `Хэш ${({ etrn: 'ЭТрН', upd: 'УПД', weight_photo: 'фото весов' })[r.doc_type] || r.doc_type}`;
    if (k === 'loading') return 'Время погрузки';
    if (k === 'unloading') return 'Время выгрузки';
    if (k === 'rejection') return 'Отказ контракта';
    if (k === 'demurrage') return 'Простой';
    if (k === 'authorization') return 'PaymentAuthorized';
    return k || 'Запись';
  }
  function blockSub(r = {}) {
    if (r.kind === 'terms') return `фрахт ${rub(r.freight_kop)}`;
    if (r.kind === 'document' || r.kind === 'doc_hash') return short(r.sha256 || r.doc_hash, 12);
    if (r.kind === 'loading' || r.kind === 'unloading') return tmEkb(r.at);
    if (r.kind === 'demurrage') return `${r.billable_minutes ?? r.minutes ?? 0} мин`;
    if (r.kind === 'authorization') return rub(r.amount_kop);
    if (r.kind === 'status' && r.amount_kop) return rub(r.amount_kop);
    return '';
  }

  function final(s) {
    const o = st.order || {};
    const minutes = st.orderCreatedMs && st.draftStartedAt ? (st.orderCreatedMs - Date.parse(st.draftStartedAt)) / 1000 : null;
    return {
      number: o.number,
      title: o.status === 'paid' ? 'Рейс прошёл от вилки цены до денег на р/с — без звонков и бумаги' : `Рейс в статусе «${o.statusLabel || o.status}»`,
      note: 'Все действия выполнены через API под сессиями четырёх ролей. Данные вымышлены, банк, ЭПД-оператор и Fabric — локальные адаптеры.',
      stats: [
        [minutes !== null ? `${Math.floor(minutes / 60)}:${String(Math.round(minutes % 60)).padStart(2, '0')}` : '—', 'заявка с водителем (цель ≤ 5:00)'],
        [rub(o.total_kop ?? o.freight_kop), 'итог перевозчику: фрахт + простой'],
        [rub(s?.downtime?.kop || o.downtime_kop), 'простой сверх 4 ч начислен сам'],
        [String((s?.blocks || []).length), 'записей в реестре, без ПДн'],
      ],
      links: [
        [`/api/edo/orders/${o.id}/package.zip`, 'Скачать пакет 115-ФЗ (ZIP)', true, true],
        [`/app/#/orders/${o.id}`, 'Открыть в кабинете', false, false],
        ['/dlt/', 'Реестр DLT', false, false],
      ],
    };
  }

  async function init() {
    for (const [role, id] of [['customer', IDS.customer], ['carrier', IDS.carrier], ['admin', IDS.admin], ['observer', IDS.observer]]) st.users[role] = await loginAs(role, id);
  }

  async function download(path) {
    const buf = await api('GET', path, null, 'customer');
    if (typeof document !== 'undefined') {
      const blob = new Blob([buf], { type: 'application/zip' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `paket-115fz-${st.order.number}.zip`;
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
    return buf;
  }

  return {
    intro: 'Металлобаза в Екатеринбурге везёт 20 т арматуры в Челябинск. Четыре стороны рейса на одном экране — нажимайте «Дальше».',
    steps, snapshot, final, init, download, flows, state: st,
    helpers: { signAll, waitDocs, waitStatus, driverStatus, gps, edoCard },
  };
}
