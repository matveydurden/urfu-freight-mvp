-- Модуль payments (ТЗ 3.5): номинальный счёт, ледгер платежей, споры, fallback, аудит.
-- Деньги — bigint в копейках. order_id — text (uuid заказа ядра в текстовом виде), без FK на таблицы ядра.

-- Ключи идемпотентности: один ключ = одна операция. Повтор с тем же ключом возвращает сохранённый результат.
CREATE TABLE IF NOT EXISTS payment_idempotency (
  key            text PRIMARY KEY,
  operation      text NOT NULL,
  request_hash   text NOT NULL,
  order_id       text,
  status         text NOT NULL CHECK (status IN ('in_progress','succeeded','failed','failed_retryable')),
  response       jsonb,
  attempts       int NOT NULL DEFAULT 1,
  locked_until   timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_idempotency_order_idx ON payment_idempotency(order_id);

CREATE TABLE IF NOT EXISTS payments (
  order_id                text PRIMARY KEY,
  customer_id             text,
  carrier_id              text,
  payer_id                text NOT NULL,
  tariff                  text NOT NULL CHECK (tariff IN ('start','business','corp')),
  tariff_bp               int NOT NULL CHECK (tariff_bp BETWEEN 0 AND 10000),
  tariff_source           text NOT NULL DEFAULT 'local',
  freight_kop             bigint NOT NULL CHECK (freight_kop > 0),
  demurrage_kop           bigint NOT NULL DEFAULT 0 CHECK (demurrage_kop >= 0),
  penalty_kop             bigint NOT NULL DEFAULT 0 CHECK (penalty_kop >= 0),
  held_kop                bigint NOT NULL DEFAULT 0 CHECK (held_kop >= 0),
  status                  text NOT NULL CHECK (status IN ('new','reserving','reserved','awaiting_acceptance','accepted','settling','settled','settled_manual','disputed','cancelled','failed')),
  prev_status             text,
  bank                    text NOT NULL,
  deal_id                 text,
  carrier                 jsonb,          -- нормализованные реквизиты получателя (ИП/ООО, р/с)
  unloaded_at             timestamptz,
  auto_accept_at          timestamptz,
  accepted_at             timestamptz,
  accept_mode             text,
  authorized_at           timestamptz,
  authorized_amount_kop   bigint,
  auth_mismatch           jsonb,
  settlement              jsonb,
  settlement_rev          int NOT NULL DEFAULT 1,
  arbiter_decision        jsonb,
  reserve_attempt         int NOT NULL DEFAULT 1,
  settled_at              timestamptz,
  settle_mode             text,
  last_error              jsonb,
  attempts                int NOT NULL DEFAULT 0,
  next_retry_at           timestamptz,
  version                 int NOT NULL DEFAULT 1,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payments_status_idx ON payments(status);
CREATE INDEX IF NOT EXISTS payments_customer_idx ON payments(customer_id);
CREATE INDEX IF NOT EXISTS payments_carrier_idx ON payments(carrier_id);
CREATE INDEX IF NOT EXISTS payments_autoaccept_idx ON payments(auto_accept_at) WHERE status = 'awaiting_acceptance';

-- Ноги движения денег: резерв, доначисление, перевозчику, платформе, возврат заказчику.
CREATE TABLE IF NOT EXISTS payment_legs (
  id                 bigserial PRIMARY KEY,
  order_id           text NOT NULL REFERENCES payments(order_id) ON DELETE CASCADE,
  kind               text NOT NULL CHECK (kind IN ('reserve','topup','carrier','platform','refund')),
  amount_kop         bigint NOT NULL CHECK (amount_kop >= 0),
  recipient          jsonb,
  status             text NOT NULL CHECK (status IN ('pending','done','failed','manual')),
  bank_operation_id  text,
  idempotency_key    text NOT NULL UNIQUE,
  error              text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_legs_order_idx ON payment_legs(order_id, id);

-- Начисления простоя из модуля driver (событие demurrage.accrued). Upsert по accrual_id: повтор события
-- не удваивает сумму, обновлённое значение по той же геозоне заменяет прежнее; итог = сумма по accrual_id.
CREATE TABLE IF NOT EXISTS payment_demurrage (
  accrual_id   text PRIMARY KEY,
  order_id     text NOT NULL,
  minutes      int NOT NULL DEFAULT 0,
  amount_kop   bigint NOT NULL CHECK (amount_kop >= 0),
  zone         text,
  received_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_demurrage_order_idx ON payment_demurrage(order_id);

CREATE TABLE IF NOT EXISTS payment_penalties (
  id          bigserial PRIMARY KEY,
  order_id    text NOT NULL,
  rule_code   text NOT NULL,
  amount_kop  bigint NOT NULL CHECK (amount_kop > 0),
  note        text,
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_penalties_order_idx ON payment_penalties(order_id);

CREATE TABLE IF NOT EXISTS payment_disputes (
  id                  bigserial PRIMARY KEY,
  order_id            text NOT NULL,
  status              text NOT NULL CHECK (status IN ('open','resolved')),
  opened_by           text,
  opened_role         text,
  reason              text NOT NULL,
  opened_at           timestamptz NOT NULL DEFAULT now(),
  decision            text CHECK (decision IN ('carrier','customer','partial')),
  carrier_amount_kop  bigint,
  comment             text,
  resolved_by         text,
  resolved_at         timestamptz
);
-- не больше одного открытого спора на рейс
CREATE UNIQUE INDEX IF NOT EXISTS payment_disputes_one_open ON payment_disputes(order_id) WHERE status = 'open';

-- Аудит-журнал платёжного модуля: цепочка SHA-256 (каждая запись ссылается на хэш предыдущей).
CREATE TABLE IF NOT EXISTS payment_audit (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor_id    text,
  actor_role  text,
  action      text NOT NULL,
  order_id    text,
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  prev_hash   text NOT NULL,
  hash        text NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS payment_audit_order_idx ON payment_audit(order_id, id);

-- Состояние модуля: fallback-рубильник, здоровье банка (переживает рестарт — SLA-таймер не сбрасывается).
CREATE TABLE IF NOT EXISTS payment_state (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Ручные закрытия рейсов в режиме fallback: кто, когда, почему.
CREATE TABLE IF NOT EXISTS payment_manual_closures (
  id              bigserial PRIMARY KEY,
  order_id        text NOT NULL UNIQUE,
  closed_by       text NOT NULL,
  closed_role     text,
  closed_at       timestamptz NOT NULL,
  reason          text NOT NULL,
  carrier_kop     bigint NOT NULL,
  commission_kop  bigint NOT NULL,
  refund_kop      bigint NOT NULL,
  outage_minutes  int
);
