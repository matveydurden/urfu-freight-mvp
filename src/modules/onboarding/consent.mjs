// Согласие на обработку персональных данных (152-ФЗ, ст. 9): opt-in, версия текста, время,
// хэш IP (HMAC, IP в открытом виде не хранится), отзыв. Чистые функции — БД снаружи.
import crypto from 'node:crypto';

export const CONSENT_TEXTS = {
  'pd-2026-12-v1': {
    version: 'pd-2026-12-v1',
    title: 'Согласие на обработку персональных данных и размещение в каталоге перевозчиков',
    text: [
      'Я, действуя от имени указанной организации (ИП), свободно, своей волей и в своём интересе даю ООО «РейсКонтроль» (оператор) согласие на обработку персональных данных: ФИО, телефон, e-mail, ИНН, ОГРНИП, сведения о транспортном средстве (тип кузова, длина, тоннаж, госномер, данные СТС), регион работы.',
      'Цели: проверка контрагента, размещение профиля в региональном каталоге перевозчиков УрФО, подбор рейсов, заключение и исполнение договоров перевозки, расчёты через номинальный счёт.',
      'Действия: сбор, запись, систематизация, хранение (на серверах в РФ), уточнение, использование, передача заказчикам платформы в объёме карточки каталога, обезличивание, блокирование, удаление.',
      'Согласие действует до его отзыва. Отозвать согласие можно в личном кабинете или письмом оператору; после отзыва профиль немедленно скрывается из каталога, а данные удаляются в срок до 30 дней, кроме сведений, которые оператор обязан хранить по закону (документы исполненных рейсов).',
    ].join('\n\n'),
  },
};

export const CURRENT_CONSENT_VERSION = 'pd-2026-12-v1';

export function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

export function consentText(version = CURRENT_CONSENT_VERSION) {
  const t = CONSENT_TEXTS[version];
  if (!t) return null;
  return { ...t, sha256: sha256Hex(t.text) };
}

/** HMAC-SHA256 IP с солью из env: доказательство источника без хранения IP. */
export function hashIp(ip, salt) {
  if (!salt) throw new Error('Не задана соль для хэша IP (CONSENT_IP_SALT)');
  const norm = String(ip || 'unknown').replace(/^::ffff:/, '').trim();
  return crypto.createHmac('sha256', salt).update(norm).digest('hex');
}

/**
 * Готовит запись согласия. accepted должно быть строго true (галочка, не предзаполненная).
 * @returns {{ok:true, record} | {ok:false, error}}
 */
export function buildConsent({ orgId, userId = null, accepted, version, ip, userAgent, salt, now = new Date() }) {
  if (accepted !== true) return { ok: false, error: 'Нужно явное согласие на обработку персональных данных (152-ФЗ)' };
  const v = version || CURRENT_CONSENT_VERSION;
  const t = consentText(v);
  if (!t) return { ok: false, error: `Неизвестная версия текста согласия: ${v}` };
  if (v !== CURRENT_CONSENT_VERSION) {
    return { ok: false, error: 'Текст согласия обновился — перезагрузите страницу и подтвердите актуальную версию' };
  }
  return {
    ok: true,
    record: {
      org_id: orgId,
      user_id: userId,
      text_version: v,
      text_sha256: t.sha256,
      ip_hash: hashIp(ip, salt),
      user_agent: userAgent ? String(userAgent).slice(0, 300) : null,
      given_at: now,
      revoked_at: null,
      revoke_ip_hash: null,
    },
  };
}

/** Действующее согласие = самая поздняя запись, не отозванная. */
export function activeConsent(consents = []) {
  const sorted = [...consents].sort((a, b) => new Date(b.given_at) - new Date(a.given_at));
  const last = sorted[0];
  return last && !last.revoked_at ? last : null;
}

export function revokeRecord(consent, { ip, salt, now = new Date() }) {
  if (!consent) return { ok: false, error: 'Действующего согласия нет' };
  if (consent.revoked_at) return { ok: false, error: 'Согласие уже отозвано' };
  return { ok: true, patch: { revoked_at: now, revoke_ip_hash: hashIp(ip, salt) } };
}

/**
 * Единственное правило видимости в каталоге (зеркалит SQL-представление onb_catalog_carriers):
 * перевозчик, организация активна, модерация одобрена, флаг каталога, действующее согласие, KYC не провален.
 */
export function isCatalogVisible(org, consents) {
  if (!org || org.kind !== 'carrier') return false;
  if (org.status !== 'active') return false;
  if (org.moderation_status !== 'approved') return false;
  if (!org.catalog_visible) return false;
  if (org.kyc_status === 'failed') return false;
  return Boolean(activeConsent(consents));
}
