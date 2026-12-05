-- Ядро: организации, пользователи, сессии (ТЗ п.4: organizations, users).
-- gen_random_uuid() встроен в PostgreSQL 13+, расширения не нужны.

CREATE TABLE organizations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text NOT NULL CHECK (kind IN ('customer','carrier','platform','observer')),
  legal_form      text NOT NULL DEFAULT 'OOO' CHECK (legal_form IN ('OOO','IP','AO','PAO','BANK','OTHER')),
  name            text NOT NULL,
  short_name      text,
  inn             text NOT NULL UNIQUE CHECK (inn ~ '^\d{10}$|^\d{12}$'),
  kpp             text,
  ogrn            text,
  okved_main      text,
  region_code     text,                 -- код субъекта РФ: 66, 74, 45, 72, 86, 89
  city            text,
  tax_regime      text CHECK (tax_regime IN ('vat','no_vat')),
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('imported','invited','active','blocked')),
  kyc_status      text NOT NULL DEFAULT 'pending' CHECK (kyc_status IN ('pending','passed','failed','manual_review')),
  kyc_provider    text,
  kyc_checked_at  timestamptz,
  kyc_result      jsonb,
  bank_bik        text,
  bank_account    text,                 -- р/с юрлица/ИП (40702/40802), карты физлиц запрещены
  bank_name       text,
  tariff          text CHECK (tariff IN ('start','business','corp')),  -- для заказчиков
  catalog_visible boolean NOT NULL DEFAULT false,  -- в каталоге строго после opt-in
  source          text NOT NULL DEFAULT 'seed',    -- seed | csv_import | self_signup
  contact_phone   text,
  contact_email   text,
  meta            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX organizations_kind_idx ON organizations(kind, status);

CREATE TABLE users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid REFERENCES organizations(id) ON DELETE SET NULL,
  role             text NOT NULL CHECK (role IN ('customer','carrier','admin','observer')),
  full_name        text NOT NULL,
  phone            text UNIQUE,
  email            text,
  telegram_chat_id text,
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('invited','active','blocked')),
  consent_at       timestamptz,          -- opt-in 152-ФЗ (детали — в модуле onboarding)
  consent_version  text,
  is_demo          boolean NOT NULL DEFAULT false,
  meta             jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_login_at    timestamptz
);
CREATE INDEX users_org_idx ON users(org_id);

-- Сессии: хранится только SHA-256 токена
CREATE TABLE sessions (
  token_hash  text PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

-- Одноразовые коды входа по телефону (хэши, без открытых значений)
CREATE TABLE otp_codes (
  phone_hash  text PRIMARY KEY,
  code_hash   text NOT NULL,
  attempts    int NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL
);

-- Аудит действий без ПДн: только id и коды действий
CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor_id    uuid,
  actor_role  text,
  action      text NOT NULL,
  entity      text,
  entity_id   text,
  meta        jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_entity_idx ON audit_log(entity, entity_id);
