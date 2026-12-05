// Канонический JSON и SHA-256 для DLT-слоя.
// Канонизация: ключи объектов по возрастанию (сравнение по кодовым точкам UTF-16, как Array.prototype.sort),
// без пробелов, undefined-поля выбрасываются. Числа — только безопасные целые (суммы в копейках, минуты),
// поэтому представление однозначно и совпадает с Go (encoding/json для map[string]any сортирует ключи так же
// для ASCII-ключей, а все ключи записи — ASCII).
import crypto from 'node:crypto';

export const ZERO_HASH = '0'.repeat(64);

export function canonicalJson(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value)) {
        throw new TypeError(`canonicalJson: допускаются только безопасные целые числа, получено ${value}`);
      }
      return String(value);
    case 'object': {
      const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
    }
    default:
      throw new TypeError(`canonicalJson: неподдерживаемый тип ${typeof value}`);
  }
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function isSha256Hex(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}
