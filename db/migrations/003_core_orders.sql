-- Ядро: заявки/рейсы и история статусов (ТЗ п.4: orders).
-- Статусы (ТЗ 3.3): created Создана → reserved Резерв денег → assigned Водитель назначен →
-- loading На погрузке → in_transit В пути → unloaded Выгружен → paid Оплачено / dispute Спор;
-- cancelled Отменена — расширение для отмены до погрузки.

CREATE SEQUENCE order_number_seq START 1001;

CREATE TABLE orders (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number                     text NOT NULL UNIQUE,
  sandbox                    text,                    -- id песочницы режима «Показ» (NULL — боевые данные)
  customer_org_id            uuid NOT NULL REFERENCES organizations(id),
  created_by                 uuid REFERENCES users(id),
  carrier_org_id             uuid REFERENCES organizations(id),
  driver_user_id             uuid REFERENCES users(id),
  vehicle_id                 uuid REFERENCES vehicles(id),
  -- маршрут
  from_city                  text NOT NULL,
  from_region                text,
  from_address               text,
  from_lat                   double precision,
  from_lon                   double precision,
  to_city                    text NOT NULL,
  to_region                  text,
  to_address                 text,
  to_lat                     double precision,
  to_lon                     double precision,
  geofence_radius_m          int NOT NULL DEFAULT 500,
  distance_km                numeric(8,1),
  route_provider             text,
  -- груз и требования к машине
  metal_type                 text,
  cargo_weight_t             numeric(5,1),
  body_type                  text CHECK (body_type IN ('shalanda','tent_top','tent','bort')),
  length_m                   numeric(4,1) CHECK (length_m IN (6, 12, 13.6)),
  need_koniki                boolean NOT NULL DEFAULT false,
  loading_at                 timestamptz,
  -- деньги (копейки)
  price_min_kop              bigint,
  price_max_kop              bigint,
  freight_kop                bigint NOT NULL CHECK (freight_kop > 0),
  tariff                     text NOT NULL DEFAULT 'start' CHECK (tariff IN ('start','business','corp')),
  commission_bp              int NOT NULL DEFAULT 300,     -- базисные пункты: 300 = 3%
  commission_kop             bigint NOT NULL DEFAULT 0,
  downtime_norm_minutes      int NOT NULL DEFAULT 240,
  downtime_rate_kop_per_hour bigint NOT NULL DEFAULT 100000,
  loading_downtime_minutes   int NOT NULL DEFAULT 0,       -- фактическая стоянка в геозоне
  unloading_downtime_minutes int NOT NULL DEFAULT 0,
  downtime_billable_minutes  int NOT NULL DEFAULT 0,       -- сверх норматива, к оплате
  downtime_kop               bigint NOT NULL DEFAULT 0,
  penalty_kop                bigint NOT NULL DEFAULT 0,
  total_kop                  bigint,                       -- фрахт + простой − штраф
  -- статус
  status                     text NOT NULL DEFAULT 'created'
                             CHECK (status IN ('created','reserved','assigned','loading','in_transit','unloaded','paid','dispute','cancelled')),
  status_changed_at          timestamptz NOT NULL DEFAULT now(),
  draft_started_at           timestamptz,                  -- начало заполнения заявки (метрика «≤ 5 минут»)
  created_at                 timestamptz NOT NULL DEFAULT now(),
  reserved_at                timestamptz,
  assigned_at                timestamptz,
  loading_started_at         timestamptz,
  loaded_at                  timestamptz,
  unloaded_at                timestamptz,
  paid_at                    timestamptz,
  cancelled_at               timestamptz,
  auto_accept_at             timestamptz,
  dispute_open               boolean NOT NULL DEFAULT false,
  closed_manually            boolean NOT NULL DEFAULT false,
  manual_reason              text,
  meta                       jsonb NOT NULL DEFAULT '{}'::jsonb,
  version                    int NOT NULL DEFAULT 1,
  updated_at                 timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_customer_idx ON orders(customer_org_id, status);
CREATE INDEX orders_carrier_idx ON orders(carrier_org_id, status);
CREATE INDEX orders_driver_idx ON orders(driver_user_id, status);
CREATE INDEX orders_sandbox_idx ON orders(sandbox);

CREATE TABLE order_status_history (
  id           bigserial PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status  text,
  to_status    text NOT NULL,
  actor_id     uuid,
  actor_role   text NOT NULL,
  reason       text,
  at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_status_history_order_idx ON order_status_history(order_id, id);
