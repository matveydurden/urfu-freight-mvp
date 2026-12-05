// Мониторинг здоровья API банка и SLA-таймер сбоя.
// Состояние хранится в payment_state['bank_health'] — таймер сбоя переживает рестарт.
// Сбоем считаются только «технические» ошибки (таймаут, 5xx, 429). Бизнес-отказ банка = API живо.
// Алерты: warning (15 мин), major (60 мин), critical (= порог fallback, по умолчанию 4 ч) — каждый один раз за сбой.

const KEY = 'bank_health';

export function createBankHealth({ repo, now = () => Date.now(), outageHours = 4, failThreshold = 2, onAlert = () => {}, onChange = () => {} } = {}) {
  let queue = Promise.resolve();
  const serial = (fn) => {
    const r = queue.then(fn);
    queue = r.catch(() => {});
    return r;
  };
  const iso = () => new Date(now()).toISOString();
  const fresh = () => ({ status: 'up', downSince: null, firstFailAt: null, lastOkAt: null, lastFailAt: null, lastError: null, consecutiveFailures: 0, alertsSent: [], recent: [] });
  const load = async () => ({ ...fresh(), ...((await repo.getState(KEY)) || {}) });

  const thresholds = () => [
    { level: 'warning', minutes: 15 },
    { level: 'major', minutes: 60 },
    { level: 'critical', minutes: Math.round(outageHours * 60) },
  ];

  function view(s) {
    const outageMinutes = s.downSince ? Math.max(0, Math.floor((now() - Date.parse(s.downSince)) / 60000)) : 0;
    const slaMinutes = Math.round(outageHours * 60);
    return {
      status: s.status,
      statusLabel: { up: 'Работает', degraded: 'Нестабильно', down: 'Сбой API' }[s.status],
      downSince: s.downSince,
      outageMinutes,
      slaMinutes,
      slaBreached: s.status === 'down' && outageMinutes >= slaMinutes,
      slaRemainingMinutes: s.status === 'down' ? Math.max(0, slaMinutes - outageMinutes) : slaMinutes,
      lastOkAt: s.lastOkAt,
      lastFailAt: s.lastFailAt,
      lastError: s.lastError,
      consecutiveFailures: s.consecutiveFailures,
      alertsSent: s.alertsSent,
      recent: s.recent,
    };
  }

  const pushRecent = (s, entry) => {
    s.recent = [entry, ...(s.recent || [])].slice(0, 20);
  };

  return {
    recordSuccess: (latencyMs = null) =>
      serial(async () => {
        const s = await load();
        const wasDown = s.status !== 'up';
        const prevDownSince = s.downSince;
        Object.assign(s, { status: 'up', downSince: null, firstFailAt: null, lastOkAt: iso(), consecutiveFailures: 0, alertsSent: [] });
        pushRecent(s, { at: iso(), ok: true, latencyMs });
        await repo.setState(KEY, s);
        if (wasDown) await onChange({ status: 'up', recoveredAt: iso(), downSince: prevDownSince });
        return view(s);
      }),

    recordFailure: (err) =>
      serial(async () => {
        const s = await load();
        const at = iso();
        s.consecutiveFailures += 1;
        s.lastFailAt = at;
        s.lastError = { code: err?.code || 'ERROR', message: String(err?.message || err).slice(0, 300) };
        if (!s.firstFailAt) s.firstFailAt = at;
        const prev = s.status;
        if (s.consecutiveFailures >= failThreshold) {
          s.status = 'down';
          if (!s.downSince) s.downSince = s.firstFailAt;
        } else {
          s.status = 'degraded';
        }
        pushRecent(s, { at, ok: false, code: s.lastError.code });
        await repo.setState(KEY, s);
        if (prev !== s.status) await onChange({ status: s.status, downSince: s.downSince });
        return view(s);
      }),

    /** Проверить пороги SLA и отправить ещё не отправленные алерты. */
    evaluate: () =>
      serial(async () => {
        const s = await load();
        const v = view(s);
        if (s.status !== 'down') return v;
        const fired = [];
        for (const t of thresholds()) {
          if (v.outageMinutes >= t.minutes && !s.alertsSent.includes(t.level)) {
            s.alertsSent.push(t.level);
            fired.push(t);
          }
        }
        if (fired.length) {
          await repo.setState(KEY, s);
          for (const t of fired) await onAlert({ level: t.level, outageMinutes: v.outageMinutes, downSince: s.downSince, slaBreached: t.level === 'critical' });
        }
        return view(s);
      }),

    status: async () => view(await load()),

    /** Только для демо/мока: сдвинуть начало сбоя в прошлое (имитация «сбой длится > 4 ч»). */
    backdate: (minutes) =>
      serial(async () => {
        const s = await load();
        if (s.status !== 'down') {
          Object.assign(s, { status: 'down', consecutiveFailures: Math.max(failThreshold, s.consecutiveFailures), lastError: s.lastError || { code: 'API_DOWN', message: 'Имитация сбоя' } });
        }
        const base = s.downSince ? Date.parse(s.downSince) : now();
        s.downSince = new Date(Math.min(base, now()) - minutes * 60000).toISOString();
        s.firstFailAt = s.downSince;
        await repo.setState(KEY, s);
        return view(s);
      }),
  };
}
