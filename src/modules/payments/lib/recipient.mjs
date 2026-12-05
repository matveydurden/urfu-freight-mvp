// Проверка получателя выплаты: только ИП / юрлицо (ООО, АО) с расчётным счётом.
// Выплаты на карты и счета физлиц запрещены (ТЗ 3.5) — отказ с ошибкой RECIPIENT_FORBIDDEN.
//
// Балансовые счета 2-го порядка (План счетов кредитных организаций, Положение ЦБ № 809-П):
//   40702 — коммерческие организации (ООО, АО) ; 40802 — индивидуальные предприниматели;
//   40817 / 40820 — счета физических лиц (резидентов / нерезидентов), к ним же привязаны карты;
//   423xx / 426xx — вклады физлиц.
import { perr } from './errors.mjs';

const FORM_ALIASES = {
  ooo: 'OOO', 'ооо': 'OOO', ao: 'AO', 'ао': 'AO', pao: 'PAO', 'пао': 'PAO', zao: 'AO', 'зао': 'AO',
  ip: 'IP', 'ип': 'IP',
  fl: 'FL', 'фл': 'FL', individual: 'FL', person: 'FL', 'физлицо': 'FL', 'физ': 'FL',
  self_employed: 'NPD', npd: 'NPD', 'нпд': 'NPD', 'самозанятый': 'NPD',
};

export const LEGAL_ENTITY_FORMS = new Set(['OOO', 'AO', 'PAO']);
const PERSONAL_PREFIXES = ['40817', '40820', '423', '426'];

export function normalizeLegalForm(f) {
  const k = String(f ?? '').trim().toLowerCase().replace(/[.\s]/g, '');
  return FORM_ALIASES[k] || String(f ?? '').trim().toUpperCase();
}

export function innValid(inn) {
  const s = String(inn ?? '');
  if (!/^\d{10}$|^\d{12}$/.test(s)) return false;
  const d = s.split('').map(Number);
  const chk = (w) => (w.reduce((a, x, i) => a + x * d[i], 0) % 11) % 10;
  if (d.length === 10) return chk([2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[9];
  return chk([7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[10] && chk([3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[11];
}

export function luhnValid(num) {
  const s = String(num);
  let sum = 0;
  for (let i = 0; i < s.length; i++) {
    let x = Number(s[s.length - 1 - i]);
    if (i % 2 === 1) { x *= 2; if (x > 9) x -= 9; }
    sum += x;
  }
  return sum % 10 === 0;
}

const W = [7, 1, 3];
function keySum(bik, account) {
  const s = String(bik).slice(-3) + String(account);
  let sum = 0;
  for (let i = 0; i < s.length; i++) sum += (Number(s[i]) * W[i % 3]) % 10;
  return sum % 10;
}

/** Контрольный ключ р/с по БИК (для обычного банка — последние 3 цифры БИК). */
export function accountKeyValid(bik, account) {
  return /^\d{9}$/.test(String(bik)) && /^\d{20}$/.test(String(account)) && keySum(bik, account) === 0;
}

/** Проставить корректный контрольный разряд (9-я цифра) — для сидов и тестов. */
export function withControlKey(bik, account20) {
  const a = String(account20).split('');
  a[8] = '0';
  const s = keySum(bik, a.join(''));
  a[8] = String(((10 - s) % 10) * 7 % 10);
  return a.join('');
}

const digits = (v) => String(v ?? '').replace(/[\s-]/g, '');

/**
 * @param {{legalForm:string, inn:string, account:string, bik:string, name?:string, orgId?:string}} r
 * @returns нормализованный получатель
 * @throws PaymentError RECIPIENT_FORBIDDEN (физлицо/карта) | RECIPIENT_INVALID (реквизиты)
 */
export function validateRecipient(r, { role = 'carrier' } = {}) {
  if (!r || typeof r !== 'object') throw perr('RECIPIENT_INVALID', 'Не указаны реквизиты получателя', 400);
  const form = normalizeLegalForm(r.legalForm ?? r.legal_form);
  const account = digits(r.account ?? r.bankAccount ?? r.bank_account);
  const bik = digits(r.bik ?? r.bankBik ?? r.bank_bik);
  const inn = digits(r.inn);

  if (form === 'FL' || form === 'NPD') {
    throw perr('RECIPIENT_FORBIDDEN', 'Выплаты физическим лицам (в т.ч. самозанятым) запрещены: получатель должен быть ИП или ООО с расчётным счётом', 422, { role });
  }
  // 13–19 цифр — номер карты (даже с опечаткой в контрольной цифре): не р/с, выплата физлицу
  if (/^\d{13,19}$/.test(account)) {
    throw perr('RECIPIENT_FORBIDDEN', 'Выплаты на банковские карты физлиц запрещены: укажите расчётный счёт ИП/ООО', 422, { role });
  }
  if (/^\d{20}$/.test(account) && PERSONAL_PREFIXES.some((p) => account.startsWith(p))) {
    throw perr('RECIPIENT_FORBIDDEN', 'Счёт принадлежит физическому лицу (40817/40820/вклад): выплаты физлицам запрещены', 422, { role });
  }
  if (form !== 'IP' && !LEGAL_ENTITY_FORMS.has(form)) {
    throw perr('RECIPIENT_INVALID', `Недопустимая организационно-правовая форма получателя: «${r.legalForm ?? r.legal_form ?? ''}»`, 422, { role });
  }
  if (!/^\d{20}$/.test(account)) throw perr('RECIPIENT_INVALID', 'Расчётный счёт должен содержать 20 цифр', 422, { role });
  if (!/^04\d{7}$/.test(bik)) throw perr('RECIPIENT_INVALID', 'БИК должен содержать 9 цифр и начинаться с 04', 422, { role });
  const needPrefix = form === 'IP' ? '40802' : '40702';
  if (!account.startsWith(needPrefix)) {
    throw perr('RECIPIENT_INVALID', `${form === 'IP' ? 'ИП' : 'Юрлицо'}: расчётный счёт должен начинаться с ${needPrefix}`, 422, { role });
  }
  if (!accountKeyValid(bik, account)) throw perr('RECIPIENT_INVALID', 'Не сходится контрольный ключ расчётного счёта с БИК', 422, { role });
  const innLen = form === 'IP' ? 12 : 10;
  if (inn.length !== innLen || !innValid(inn)) {
    throw perr('RECIPIENT_INVALID', `Некорректный ИНН ${form === 'IP' ? 'ИП (12 цифр)' : 'юрлица (10 цифр)'}`, 422, { role });
  }
  return { legalForm: form, inn, account, bik, name: r.name ? String(r.name).slice(0, 200) : '', orgId: r.orgId ?? r.org_id ?? null };
}

/** Маска счёта для UI/журналов: 40702•••••••••••1234. */
export const maskAccount = (a) => (a ? `${String(a).slice(0, 5)}•••${String(a).slice(-4)}` : '');
