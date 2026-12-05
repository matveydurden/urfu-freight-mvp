-- Модуль onboarding: opt-in согласия 152-ФЗ, invite-ссылки, импорт CSV, проверки ИНН, модерация.
-- Таблицы ядра (organizations, users, vehicles) не пересоздаются — только свои таблицы и представление каталога.

-- Профиль онбординга 1:1 с организацией: модерация и поля, которых нет в ядре.
CREATE TABLE onb_profiles (
  org_id             uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  moderation_status  text NOT NULL DEFAULT 'pending' CHECK (moderation_status IN ('pending','approved','rejected')),
  moderation_note    text,
  moderated_at       timestamptz,
  moderated_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  contact_name       text,
  rating             numeric(2,1) CHECK (rating IS NULL OR (rating >= 0 AND rating <= 5)),
  import_batch_id    bigint,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX onb_profiles_moderation_idx ON onb_profiles(moderation_status);

-- Версии текста согласия: доказательство, какой именно текст подтвердил субъект.
CREATE TABLE onb_consent_texts (
  version       text PRIMARY KEY,
  title         text NOT NULL,
  body          text NOT NULL,
  sha256        text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  published_at  timestamptz NOT NULL DEFAULT now()
);

-- Согласия: запись не удаляется; отзыв — отметка времени. Не больше одного действующего согласия на организацию.
CREATE TABLE onb_consents (
  id              bigserial PRIMARY KEY,
  org_id          uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         uuid REFERENCES users(id) ON DELETE SET NULL,
  subject         text NOT NULL CHECK (subject IN ('carrier','customer')),
  text_version    text NOT NULL REFERENCES onb_consent_texts(version),
  text_sha256     text NOT NULL,
  ip_hash         text NOT NULL,             -- HMAC-SHA256(IP, CONSENT_IP_SALT), IP в открытом виде не хранится
  user_agent      text,
  given_at        timestamptz NOT NULL DEFAULT now(),
  revoked_at      timestamptz,
  revoke_ip_hash  text,
  revoke_reason   text
);
CREATE INDEX onb_consents_org_idx ON onb_consents(org_id, given_at DESC);
CREATE UNIQUE INDEX onb_consents_one_active ON onb_consents(org_id) WHERE revoked_at IS NULL;

-- Партии импорта CSV (реестр ОКВЭД 49.41 / тёплая база).
CREATE TABLE onb_import_batches (
  id          bigserial PRIMARY KEY,
  source      text NOT NULL CHECK (source IN ('registry','warm')),
  filename    text,
  total       int NOT NULL DEFAULT 0,
  created     int NOT NULL DEFAULT 0,
  existing    int NOT NULL DEFAULT 0,
  rejected    int NOT NULL DEFAULT 0,
  report      jsonb NOT NULL DEFAULT '{}'::jsonb,   -- отбраковка: номер строки + причина (без ПДн)
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Invite-ссылки: хранится только SHA-256 токена.
CREATE TABLE onb_invites (
  id          bigserial PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  batch_id    bigint REFERENCES onb_import_batches(id) ON DELETE SET NULL,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  revoked_at  timestamptz
);
CREATE INDEX onb_invites_org_idx ON onb_invites(org_id);

-- История автопроверок по ИНН (ответ провайдера целиком — для разбора админом).
CREATE TABLE onb_inn_checks (
  id          bigserial PRIMARY KEY,
  org_id      uuid REFERENCES organizations(id) ON DELETE CASCADE,
  inn         text NOT NULL,
  provider    text NOT NULL,
  kyc_status  text NOT NULL CHECK (kyc_status IN ('passed','failed','manual_review')),
  result      jsonb NOT NULL,
  actor_id    uuid,
  checked_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX onb_inn_checks_org_idx ON onb_inn_checks(org_id, checked_at DESC);

-- Журнал модерации (профили и машины).
CREATE TABLE onb_moderation_log (
  id          bigserial PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  vehicle_id  uuid REFERENCES vehicles(id) ON DELETE SET NULL,
  action      text NOT NULL,
  note        text,
  actor_id    uuid,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX onb_moderation_log_org_idx ON onb_moderation_log(org_id, at DESC);

-- ЕДИНСТВЕННЫЙ источник каталога перевозчиков (152-ФЗ): действующее opt-in согласие + одобренная модерация.
-- Модуль pricing (каталог, подбор, проверка водителя при создании заявки) читает перевозчиков только отсюда.
CREATE VIEW onb_catalog_carriers AS
SELECT o.id AS org_id, o.name, o.short_name, o.legal_form, o.region_code, o.city, o.tax_regime, o.kyc_status,
       p.rating, p.moderated_at
  FROM organizations o
  JOIN onb_profiles p ON p.org_id = o.id
 WHERE o.kind = 'carrier'
   AND o.status = 'active'
   AND o.catalog_visible
   AND p.moderation_status = 'approved'
   AND o.kyc_status <> 'failed'
   AND EXISTS (SELECT 1 FROM onb_consents c WHERE c.org_id = o.id AND c.revoked_at IS NULL);
