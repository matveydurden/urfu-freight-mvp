// Выписка KYC для пакета 115-ФЗ: принцип allowlist — в выписку попадают только реквизиты, нужные
// для идентификации контрагента (ст. 7 115-ФЗ), результат проверки и режим НДС. Контакты, meta,
// произвольные поля провайдера и ПДн водителя (кроме инициалов) отбрасываются (152-ФЗ, минимизация).
import { initials, LEGAL_FORMS, iso } from './util.mjs';

const KYC_RESULT_ALLOW = [
  'status', 'state', 'provider', 'source', 'checked_at', 'registration_date', 'liquidation', 'liquidated', 'bankruptcy',
  'has_debts', 'debts', 'debts_kop', 'tax_debt', 'mass_address', 'mass_director', 'disqualified', 'risk', 'risk_level',
  'vat', 'vat_payer', 'tax_regime', 'tax_system', 'vat_rate', 'okved', 'okved_main', 'okved_ok', 'checks', 'score', 'warnings',
  'found', 'type', 'registered_at', 'penalties_kop', 'kyc', 'manual_decision',
];

const PD_PATTERNS = [
  /\+?\d[\d\s()-]{9,}\d/, // телефоны и длинные цифровые последовательности
  /[\w.+-]+@[\w-]+\.[\w.]+/, // e-mail
];

function scrubValue(v, depth = 0) {
  if (v === null || v === undefined) return v;
  if (typeof v === 'string') return PD_PATTERNS.some((re) => re.test(v)) ? '[скрыто]' : v;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (depth > 3) return undefined;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => scrubValue(x, depth + 1));
  if (typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (/phone|email|mail|passport|birth|snils|fio|full_?name|director|address|contact|note|by$/i.test(k)) continue;
      out[k] = scrubValue(x, depth + 1);
    }
    return out;
  }
  return undefined;
}

export function maskAccount(acc) {
  if (!acc) return null;
  const s = String(acc).replace(/\D/g, '');
  if (s.length < 9) return '••••';
  return `${s.slice(0, 5)} •••• ${s.slice(-4)}`;
}

/** Выписка по организации (заказчик / перевозчик) */
export function kycExtract(org, role) {
  if (!org) return { role, missing: true };
  const result = {};
  const raw = org.kyc_result && typeof org.kyc_result === 'object' ? org.kyc_result : {};
  for (const k of KYC_RESULT_ALLOW) if (raw[k] !== undefined) result[k] = scrubValue(raw[k]);
  const removed = ['contact_phone', 'contact_email', 'meta', 'kyc_result.*(вне allowlist)'].filter((k) => k.includes('*') || org[k] !== undefined);
  return {
    role,
    legal_form: LEGAL_FORMS[org.legal_form] ?? org.legal_form ?? null,
    name: org.name || null,
    inn: org.inn || null,
    kpp: org.kpp || null,
    ogrn: org.ogrn || null,
    okved_main: org.okved_main || null,
    region_code: org.region_code || null,
    city: org.city || null,
    tax_regime: org.tax_regime || null,
    tax_regime_label: org.tax_regime === 'vat' ? 'Плательщик НДС' : org.tax_regime === 'no_vat' ? 'Без НДС' : 'не определён',
    status: org.status || null,
    kyc: {
      status: org.kyc_status || null,
      provider: org.kyc_provider || null,
      checked_at: iso(org.kyc_checked_at),
      result,
    },
    bank: org.bank_account ? { bik: org.bank_bik || null, bank_name: org.bank_name || null, account_masked: maskAccount(org.bank_account) } : null,
    redacted_fields: removed,
  };
}

/** Водитель и ТС: только инициалы и данные ТС, без телефона/ВУ/паспорта */
export function driverExtract(driver, vehicle) {
  return {
    driver: driver ? { id: driver.id || null, initials: initials(driver.full_name) || null } : null,
    vehicle: vehicle ? {
      body_type: vehicle.body_type || null,
      length_m: vehicle.length_m ?? null,
      capacity_t: vehicle.capacity_t ?? null,
      has_koniki: vehicle.has_koniki ?? null,
      reg_number: vehicle.reg_number || null,
      sts_number_masked: vehicle.sts_number ? `•••• ${String(vehicle.sts_number).slice(-4)}` : null,
      sts_photo_sha256: vehicle.sts_photo_sha256 || null,
      verification_status: vehicle.verification_status || null,
    } : null,
  };
}

export function buildKycStatement({ order, customer, carrier, driver, vehicle, generatedAt }) {
  return {
    format: 'reyskontrol.kyc-extract/1',
    purpose: 'Выписка KYC для пакета документов по 115-ФЗ (обезличено: контакты и лишние ПДн исключены)',
    order_id: order.id,
    order_number: order.number,
    generated_at: iso(generatedAt),
    parties: [kycExtract(customer, 'customer'), kycExtract(carrier, 'carrier')],
    ...driverExtract(driver, vehicle),
  };
}
