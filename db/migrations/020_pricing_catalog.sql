-- Модуль pricing: справочник УрФО (регионы, города с координатами, коэффициенты дорог), типы металла.
-- Значения совпадают с константами src/modules/pricing/geo.mjs и corridor.mjs (тест tests/pricing/sql-seed.test.mjs).

CREATE TABLE pricing_regions (
  code         text PRIMARY KEY,
  name         text NOT NULL,
  center_city  text NOT NULL,
  sort         int NOT NULL DEFAULT 0
);

CREATE TABLE pricing_cities (
  id        text PRIMARY KEY,
  name      text NOT NULL,
  region    text NOT NULL REFERENCES pricing_regions(code),
  lat       double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lon       double precision NOT NULL CHECK (lon BETWEEN -180 AND 180),
  is_center boolean NOT NULL DEFAULT false,
  seasonal  boolean NOT NULL DEFAULT false   -- нет круглогодичной автодороги (зимник/паром)
);
CREATE INDEX pricing_cities_region_idx ON pricing_cities(region);

-- Отношение «длина автодороги / расстояние по прямой» между регионами (симметрично, хранится a <= b).
CREATE TABLE pricing_road_coefficients (
  region_a  text NOT NULL REFERENCES pricing_regions(code),
  region_b  text NOT NULL REFERENCES pricing_regions(code),
  coef      numeric(4,3) NOT NULL CHECK (coef >= 1 AND coef <= 3),
  PRIMARY KEY (region_a, region_b)
);

CREATE TABLE pricing_metals (
  code          text PRIMARY KEY,
  name          text NOT NULL,
  min_length_m  numeric(4,1) NOT NULL,
  need_koniki   boolean NOT NULL DEFAULT false,
  coef          numeric(4,3) NOT NULL CHECK (coef > 0),
  bodies        text[] NOT NULL,
  sort          int NOT NULL DEFAULT 0
);

INSERT INTO pricing_regions(code, name, center_city, sort) VALUES
  ('66', 'Свердловская область', 'ekb', 0),
  ('74', 'Челябинская область', 'chel', 1),
  ('45', 'Курганская область', 'kurgan', 2),
  ('72', 'Тюменская область', 'tyumen', 3),
  ('86', 'Ханты-Мансийский АО — Югра', 'hmao', 4),
  ('89', 'Ямало-Ненецкий АО', 'salekhard', 5);

INSERT INTO pricing_cities(id, name, region, lat, lon, is_center, seasonal) VALUES
  ('ekb', 'Екатеринбург', '66', 56.8389, 60.6057, true, false),
  ('ntagil', 'Нижний Тагил', '66', 57.9101, 59.9813, false, false),
  ('kamensk', 'Каменск-Уральский', '66', 56.4149, 61.9189, false, false),
  ('pervouralsk', 'Первоуральск', '66', 56.9054, 59.9433, false, false),
  ('vpyshma', 'Верхняя Пышма', '66', 56.9758, 60.565, false, false),
  ('serov', 'Серов', '66', 59.6034, 60.5753, false, false),
  ('chel', 'Челябинск', '74', 55.1644, 61.4368, true, false),
  ('magnitogorsk', 'Магнитогорск', '74', 53.4072, 58.9791, false, false),
  ('zlatoust', 'Златоуст', '74', 55.1711, 59.6508, false, false),
  ('miass', 'Миасс', '74', 55.0456, 60.1077, false, false),
  ('kopeysk', 'Копейск', '74', 55.1166, 61.6255, false, false),
  ('kurgan', 'Курган', '45', 55.441, 65.3411, true, false),
  ('shadrinsk', 'Шадринск', '45', 56.087, 63.6331, false, false),
  ('tyumen', 'Тюмень', '72', 57.153, 65.5343, true, false),
  ('tobolsk', 'Тобольск', '72', 58.2015, 68.2536, false, false),
  ('ishim', 'Ишим', '72', 56.1129, 69.4902, false, false),
  ('hmao', 'Ханты-Мансийск', '86', 61.0042, 69.0019, true, false),
  ('surgut', 'Сургут', '86', 61.254, 73.3962, false, false),
  ('nvartovsk', 'Нижневартовск', '86', 60.9344, 76.5531, false, false),
  ('nefteyugansk', 'Нефтеюганск', '86', 61.0998, 72.6035, false, false),
  ('salekhard', 'Салехард', '89', 66.5299, 66.6136, true, true),
  ('nurengoy', 'Новый Уренгой', '89', 66.0833, 76.6333, false, false),
  ('noyabrsk', 'Ноябрьск', '89', 63.2018, 75.451, false, false);

INSERT INTO pricing_road_coefficients(region_a, region_b, coef) VALUES
  ('66', '66', 1.15),
  ('66', '74', 1.1),
  ('45', '66', 1.13),
  ('66', '72', 1.08),
  ('66', '86', 1.55),
  ('66', '89', 1.7),
  ('74', '74', 1.15),
  ('45', '74', 1.12),
  ('72', '74', 1.17),
  ('74', '86', 1.55),
  ('74', '89', 1.7),
  ('45', '45', 1.15),
  ('45', '72', 1.12),
  ('45', '86', 1.4),
  ('45', '89', 1.6),
  ('72', '72', 1.2),
  ('72', '86', 1.3),
  ('72', '89', 1.5),
  ('86', '86', 1.25),
  ('86', '89', 1.3),
  ('89', '89', 1.3);

INSERT INTO pricing_metals(code, name, min_length_m, need_koniki, coef, bodies, sort) VALUES
  ('rebar', 'Арматура (прутки 11,7 м)', 12, false, 1, ARRAY['shalanda','tent_top','bort'], 0),
  ('sheet', 'Лист г/к, х/к', 6, false, 1, ARRAY['shalanda','tent_top','bort','tent'], 1),
  ('coil', 'Рулонная сталь', 6, false, 1.1, ARRAY['shalanda','tent_top'], 2),
  ('pipe', 'Трубы', 12, true, 1.08, ARRAY['shalanda','tent_top','bort'], 3),
  ('beam', 'Балка, швеллер', 12, false, 1.05, ARRAY['shalanda','tent_top','bort'], 4),
  ('profile', 'Уголок, профильная труба', 6, false, 1, ARRAY['shalanda','tent_top','bort'], 5),
  ('wire', 'Катанка, проволока', 6, false, 1, ARRAY['shalanda','tent_top','bort','tent'], 6);

-- Начальный справочник ставок в таблицу ядра price_corridors (₽/км → копейки). Сид ядра добавляет
-- только отсутствующие пары, поэтому эти значения приоритетны. Админ правит ставки в /pricing/admin.html.
INSERT INTO price_corridors(region_code, body_type, length_m, rate_min_kop_per_km, rate_max_kop_per_km, min_order_kop)
SELECT v.region_code, v.body_type, v.length_m, v.rmin, v.rmax, v.mo FROM (VALUES
  (NULL::text, 'shalanda', 13.6::numeric, 8500::bigint, 11000::bigint, 1800000::bigint),
  (NULL::text, 'shalanda', 12::numeric, 7800::bigint, 10000::bigint, 1600000::bigint),
  (NULL::text, 'shalanda', 6::numeric, 5500::bigint, 7500::bigint, 900000::bigint),
  (NULL::text, 'tent_top', 13.6::numeric, 9000::bigint, 11500::bigint, 1900000::bigint),
  (NULL::text, 'tent_top', 12::numeric, 8200::bigint, 10500::bigint, 1700000::bigint),
  (NULL::text, 'tent_top', 6::numeric, 5800::bigint, 7800::bigint, 950000::bigint),
  (NULL::text, 'tent', 13.6::numeric, 7500::bigint, 9500::bigint, 1600000::bigint),
  (NULL::text, 'tent', 12::numeric, 7000::bigint, 9000::bigint, 1500000::bigint),
  (NULL::text, 'tent', 6::numeric, 5000::bigint, 6800::bigint, 850000::bigint),
  (NULL::text, 'bort', 13.6::numeric, 8000::bigint, 10000::bigint, 1700000::bigint),
  (NULL::text, 'bort', 12::numeric, 7500::bigint, 9500::bigint, 1600000::bigint),
  (NULL::text, 'bort', 6::numeric, 5200::bigint, 7000::bigint, 900000::bigint),
  ('86'::text, 'shalanda', 13.6::numeric, 10000::bigint, 13000::bigint, 2200000::bigint),
  ('86'::text, 'tent_top', 13.6::numeric, 10500::bigint, 13500::bigint, 2300000::bigint),
  ('89'::text, 'shalanda', 13.6::numeric, 11500::bigint, 15000::bigint, 2600000::bigint),
  ('89'::text, 'tent_top', 13.6::numeric, 12000::bigint, 15500::bigint, 2700000::bigint)
) AS v(region_code, body_type, length_m, rmin, rmax, mo)
WHERE NOT EXISTS (
  SELECT 1 FROM price_corridors p
   WHERE coalesce(p.region_code, '*') = coalesce(v.region_code, '*') AND p.body_type = v.body_type AND p.length_m = v.length_m AND p.active
);
