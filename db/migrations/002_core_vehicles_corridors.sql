-- Ядро: машины и вилки цен (ТЗ п.4: vehicles, price_corridors).

CREATE TABLE vehicles (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id              uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  driver_user_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  body_type           text NOT NULL CHECK (body_type IN ('shalanda','tent_top','tent','bort')),  -- шаланда / тент с верхней загрузкой / тент / борт
  length_m            numeric(4,1) NOT NULL CHECK (length_m IN (6, 12, 13.6)),
  capacity_t          numeric(5,1) NOT NULL CHECK (capacity_t > 0 AND capacity_t <= 60),
  has_koniki          boolean NOT NULL DEFAULT false,
  reg_number          text,
  sts_number          text,
  sts_photo_key       text,
  sts_photo_sha256    text,
  regions             text[] NOT NULL DEFAULT '{}',   -- коды регионов работы
  verification_status text NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending','verified','rejected')),
  verification_note   text,
  meta                jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX vehicles_org_idx ON vehicles(org_id);
CREATE INDEX vehicles_search_idx ON vehicles(body_type, length_m, verification_status);

-- Справочник ставок: вилка ₽/км по классу кузова (+ регион, NULL = весь УрФО).
CREATE TABLE price_corridors (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  region_code                text,
  body_type                  text NOT NULL CHECK (body_type IN ('shalanda','tent_top','tent','bort')),
  length_m                   numeric(4,1) NOT NULL CHECK (length_m IN (6, 12, 13.6)),
  rate_min_kop_per_km        bigint NOT NULL CHECK (rate_min_kop_per_km > 0),
  rate_max_kop_per_km        bigint NOT NULL,
  min_order_kop              bigint NOT NULL DEFAULT 0,
  downtime_rate_kop_per_hour bigint NOT NULL DEFAULT 100000,
  active                     boolean NOT NULL DEFAULT true,
  updated_by                 uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  CHECK (rate_max_kop_per_km >= rate_min_kop_per_km)
);
CREATE UNIQUE INDEX price_corridors_uniq ON price_corridors(coalesce(region_code,'*'), body_type, length_m) WHERE active;
