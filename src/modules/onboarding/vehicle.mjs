// Карточка машины: тип кузова, длина, тоннаж, коники, госномер, СТС. Чистая валидация.
// Коды кузова совпадают с CHECK в таблице ядра vehicles (002_core_vehicles_corridors.sql).

export const BODY_TYPES = {
  shalanda: 'Шаланда',
  tent_top: 'Тент (верхняя загрузка)',
  tent: 'Тент',
  bort: 'Бортовой',
};
/** В онбординге по ТЗ — шаланда и тент-верх; тент/борт поддерживаются таблицей ядра. */
export const ONBOARDING_BODY_TYPES = ['shalanda', 'tent_top'];
export const LENGTHS_M = [6, 12, 13.6];
/** Разумный максимум тоннажа по длине кузова (для отсечки опечаток вида «200 т»). */
export const MAX_CAPACITY_BY_LENGTH = { 6: 10, 12: 25, 13.6: 30 };

const PLATE_LETTERS = 'АВЕКМНОРСТУХ';
const LATIN_TO_CYR = { A: 'А', B: 'В', E: 'Е', K: 'К', M: 'М', H: 'Н', O: 'О', P: 'Р', C: 'С', T: 'Т', Y: 'У', X: 'Х' };

/** Госномер грузовика РФ: А123ВС 66 / А123ВС 196. Латинские двойники приводятся к кириллице. */
export function normalizePlate(raw) {
  const s = String(raw ?? '').toUpperCase().replace(/[\s-]/g, '').replace(/[ABEKMHOPCTYX]/g, (c) => LATIN_TO_CYR[c]);
  const re = new RegExp(`^[${PLATE_LETTERS}]\\d{3}[${PLATE_LETTERS}]{2}\\d{2,3}$`);
  return re.test(s) ? s : null;
}

export function parseLength(v) {
  const n = Number(String(v ?? '').replace(',', '.'));
  return LENGTHS_M.find((l) => Math.abs(l - n) < 1e-9) ?? null;
}

/**
 * @returns {{ok:true, vehicle} | {ok:false, errors:string[]}}
 */
export function validateVehicle(input = {}, { allowedBodyTypes = ONBOARDING_BODY_TYPES } = {}) {
  const errors = [];
  const body_type = String(input.body_type || '');
  if (!allowedBodyTypes.includes(body_type)) {
    errors.push(`Тип кузова: ${allowedBodyTypes.map((b) => BODY_TYPES[b]).join(' или ')}`);
  }
  const length_m = parseLength(input.length_m);
  if (length_m === null) errors.push('Длина кузова: 6, 12 или 13,6 м');
  const capacity_t = Math.round(Number(String(input.capacity_t ?? '').replace(',', '.')) * 10) / 10;
  if (!Number.isFinite(capacity_t) || capacity_t <= 0) errors.push('Тоннаж — положительное число, т');
  else if (length_m !== null && capacity_t > MAX_CAPACITY_BY_LENGTH[length_m]) {
    errors.push(`Тоннаж ${capacity_t} т нереалистичен для кузова ${String(length_m).replace('.', ',')} м (макс. ${MAX_CAPACITY_BY_LENGTH[length_m]} т)`);
  }
  const reg_number = input.reg_number ? normalizePlate(input.reg_number) : null;
  if (input.reg_number && !reg_number) errors.push('Госномер в формате А123ВС 66');
  const sts_number = input.sts_number ? String(input.sts_number).replace(/\s/g, '').toUpperCase() : null;
  if (sts_number && !/^\d{2}[0-9А-Я]{2}\d{6}$/.test(sts_number)) errors.push('Номер СТС: 10 знаков, например 66 УН 123456');
  const regions = Array.isArray(input.regions) ? [...new Set(input.regions.map(String))] : [];
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    vehicle: {
      body_type,
      length_m,
      capacity_t,
      has_koniki: input.has_koniki === true || input.has_koniki === 'true' || input.has_koniki === 'on',
      reg_number,
      sts_number,
      regions,
    },
  };
}

export const STS_MAX_BYTES = 4 * 1024 * 1024;
export const STS_MIME = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };

/** Проверка файла СТС по сигнатуре (не доверяем расширению и Content-Type клиента). */
export function sniffStsFile(buf) {
  if (!buf || !buf.length) return { ok: false, error: 'Пустой файл' };
  if (buf.length > STS_MAX_BYTES) return { ok: false, error: 'Файл больше 4 МБ' };
  const hex = buf.subarray(0, 12).toString('hex');
  if (hex.startsWith('ffd8ff')) return { ok: true, mime: 'image/jpeg', ext: 'jpg' };
  if (hex.startsWith('89504e470d0a1a0a')) return { ok: true, mime: 'image/png', ext: 'png' };
  if (hex.startsWith('52494646') && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { ok: true, mime: 'image/webp', ext: 'webp' };
  if (buf.subarray(0, 5).toString('ascii') === '%PDF-') return { ok: true, mime: 'application/pdf', ext: 'pdf' };
  return { ok: false, error: 'Нужен JPG, PNG, WEBP или PDF' };
}
