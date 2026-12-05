-- Ядро: документы рейса и телеметрия (ТЗ п.4: order_documents, telemetry_events).

CREATE TABLE order_documents (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id         uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind             text NOT NULL,      -- contract | etrn | upd | invoice | agent_report | weigh_photo | photo_loading | photo_seal | photo_unloading | kyc_extract | gps_log | other
  title            text NOT NULL,
  version          int NOT NULL DEFAULT 1,
  storage_key      text,               -- ключ в S3-совместимом хранилище
  mime             text,
  size_bytes       bigint,
  sha256           text CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  status           text NOT NULL DEFAULT 'draft',   -- draft | sent | partially_signed | signed | rejected | uploaded
  provider         text,               -- оператор ЭПД / источник
  provider_doc_id  text,
  meta             jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_documents_order_idx ON order_documents(order_id, kind);

CREATE TABLE telemetry_events (
  id               bigserial PRIMARY KEY,
  order_id         uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  user_id          uuid REFERENCES users(id),
  client_event_id  uuid NOT NULL UNIQUE,   -- дедупликация повторной доотправки из офлайн-очереди
  type             text NOT NULL,          -- gps | photo | geofence_enter | geofence_exit | status | note
  captured_at      timestamptz NOT NULL,   -- время на устройстве (в т.ч. без сети)
  received_at      timestamptz NOT NULL DEFAULT now(),
  lat              double precision,
  lon              double precision,
  accuracy_m       double precision,
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  storage_key      text,
  sha256           text,
  delayed          boolean GENERATED ALWAYS AS (received_at - captured_at > interval '60 seconds') STORED
);
CREATE INDEX telemetry_order_idx ON telemetry_events(order_id, captured_at);
