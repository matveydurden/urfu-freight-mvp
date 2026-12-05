// Логгер без ПДн: перед записью маскируются телефоны, e-mail, ИНН/СНИЛС/счета (длинные цифры),
// госномера и ФИО-подобные строки в известных полях. В логи пишем id, а не людей.
const PII_KEYS = new Set(['phone', 'email', 'full_name', 'fullName', 'name', 'inn', 'passport', 'address', 'fio', 'bank_account', 'account', 'reg_number', 'sts_number', 'token', 'code', 'password', 'authorization', 'cookie']);

export function redactString(s) {
  return String(s)
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
    .replace(/(\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/g, '[phone]')
    .replace(/\b\d{10,20}\b/g, '[digits]')
    .replace(/(?<![\p{L}\d])[АВЕКМНОРСТУХABEKMHOPCTYX]\s?\d{3}\s?[АВЕКМНОРСТУХABEKMHOPCTYX]{2}\s?\d{2,3}(?![\p{L}\d])/giu, '[regnum]');
}

export function redact(value, depth = 0) {
  if (value == null || depth > 6) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object') return value;
  if (value instanceof Error) return { error: redactString(value.message) };
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = PII_KEYS.has(k) ? '[redacted]' : redact(v, depth + 1);
  return out;
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createLogger(level = process.env.LOG_LEVEL || 'info', sink = (line) => process.stdout.write(line + '\n')) {
  const min = LEVELS[level] ?? 20;
  const write = (lvl, msg, meta) => {
    if (LEVELS[lvl] < min) return;
    sink(JSON.stringify({ t: new Date().toISOString(), lvl, msg: redactString(msg), ...(meta ? { meta: redact(meta) } : {}) }));
  };
  return {
    debug: (m, x) => write('debug', m, x),
    info: (m, x) => write('info', m, x),
    warn: (m, x) => write('warn', m, x),
    error: (m, x) => write('error', m, x),
  };
}
