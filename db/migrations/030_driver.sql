-- Модуль driver (ТЗ 3.3): состояние геозон и простоя рейса, привязка Telegram, журнал уведомлений,
-- справочник ставок простоя. Телеметрия хранится в таблице ядра telemetry_events (004),
-- фото — в order_documents (004) + S3-совместимое хранилище.
--
-- PostGIS не используется: координаты — double precision (WGS84), геометрия считается в коде
-- (haversine, см. src/modules/driver/lib/geo.mjs). Для выборки трека рейса хватает индекса по (order_id, type, captured_at).

-- Ускоряет выборку трека рейса по типу события (индекс ядра — по (order_id, captured_at) без type).
CREATE INDEX IF NOT EXISTS telemetry_order_type_idx ON telemetry_events(order_id, type, captured_at);

CREATE TABLE IF NOT EXISTS driver_order_state (
  order_id       uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  accepted_at    timestamptz,                 -- водитель нажал «Принять» (время устройства)
  accepted_by    uuid,
  zones          jsonb NOT NULL DEFAULT '[]'::jsonb,  -- последние сводки геозон: визиты, inside, минуты
  accrued        jsonb,                       -- уже начисленный простой: {amountKop, billableMinutes, lines}
  recomputed_at  timestamptz,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS driver_tg_invites (
  code        text PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  chat_id     text
);
CREATE INDEX IF NOT EXISTS driver_tg_invites_user_idx ON driver_tg_invites(user_id);

CREATE TABLE IF NOT EXISTS driver_notifications (
  id                   bigserial PRIMARY KEY,
  user_id              uuid,
  order_id             uuid,
  chat_id              text,
  kind                 text NOT NULL,        -- assigned | status | demurrage | dispute | geofence | accepted | link | info
  text                 text NOT NULL,
  provider             text NOT NULL,        -- mock | telegram
  status               text NOT NULL,        -- sent | mock | no_chat | error
  error                text,
  provider_message_id  text,
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS driver_notifications_order_idx ON driver_notifications(order_id, id);

-- Справочник ставок простоя (₽/ч) — колонка ядра price_corridors.downtime_rate_kop_per_hour (по кузову и длине).
-- Модуль driver подставляет её в orders.downtime_rate_kop_per_hour при создании заявки (хук beforeCreate),
-- если ставку не задал заказчик/pricing; дальше ставка в рейсе фиксирована.
