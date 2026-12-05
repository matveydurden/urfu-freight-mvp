-- Модуль 4 «ЭДО»: подписи (титулы ЭТрН, стороны УПД/договора), журнал оператора ИС ЭПД, служебные флаги.
-- Сами документы и их версии — в order_documents ядра (одна строка = одна версия kind+version).

-- Не более одной строки на (рейс, тип, версия) для генерируемых документов (фото могут быть многократными).
CREATE UNIQUE INDEX IF NOT EXISTS edo_order_documents_version_uq
  ON order_documents (order_id, kind, version)
  WHERE kind IN ('contract', 'etrn', 'upd', 'invoice', 'agent_report');

CREATE TABLE IF NOT EXISTS edo_signatures (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id      uuid NOT NULL REFERENCES order_documents(id) ON DELETE CASCADE,
  order_id         uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  step             text NOT NULL,                 -- T1..T4 | customer | carrier | seller | buyer | issuer | agent | principal
  role             text NOT NULL CHECK (role IN ('customer', 'carrier', 'admin', 'observer')),
  user_id          uuid REFERENCES users(id) ON DELETE SET NULL,
  signer_org_id    uuid REFERENCES organizations(id) ON DELETE SET NULL,
  signed_hash      text NOT NULL CHECK (signed_hash ~ '^[0-9a-f]{64}$'),  -- SHA-256 подписанного сообщения
  message          text NOT NULL,                 -- канонический JSON: хэш документа + шаг + сведения титула
  signature        text NOT NULL,                 -- base64 (мок: HMAC-SHA256; бой: CAdES)
  algorithm        text,
  certificate      jsonb NOT NULL DEFAULT '{}'::jsonb,
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,  -- сведения титула (время, масса, пломбы, оговорки)
  provider         text,
  storage_key      text,                          -- order/<id>/<kind>-vN.<step>.sig.json
  operator_status  text,                          -- delivered | pending | local
  signed_at        timestamptz NOT NULL,
  UNIQUE (document_id, step)
);
CREATE INDEX IF NOT EXISTS edo_signatures_order_idx ON edo_signatures (order_id, signed_at);

CREATE TABLE IF NOT EXISTS edo_operator_log (
  id           bigserial PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  document_id  uuid REFERENCES order_documents(id) ON DELETE CASCADE,
  provider     text NOT NULL,
  op           text NOT NULL,                     -- create | title | reject | retry
  ok           boolean NOT NULL,
  receipts     jsonb NOT NULL DEFAULT '[]'::jsonb,
  error        text,
  at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS edo_operator_log_order_idx ON edo_operator_log (order_id, id);

CREATE TABLE IF NOT EXISTS edo_kv (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
