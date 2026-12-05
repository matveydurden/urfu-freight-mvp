# Модуль `driver` — исполнение рейса, PWA водителя, геозоны и простой (ТЗ, модуль 3)

## Что сделано
- **PWA водителя** `/driver/index.html`: manifest (`standalone`, иконки 192/512/maskable/SVG), module service worker (офлайн-оболочка, Background Sync), установка на экран (`beforeinstallprompt`; в Chrome ошибок устанавливаемости нет, кроме `in-incognito` в тестовом профиле). Экраны: вход (демо-водители или телефон + код), список рейсов, карточка рейса, очередь отправки, профиль с привязкой Telegram.
- **Статусы**: «Принять» → «На погрузке» → «В пути» → «Выгружен». Сервер проверяет переход дважды: правило модуля (`lib/status.mjs`: принять можно из «Резерв денег», грузиться только после принятия, повтор уже выполненного = `already_done`) и автомат ядра (`orders.transition`, роль `carrier`). Время статуса в `orders.*_at` — время устройства (`opts.at`), не время приёма.
- **Фото** укладки, пломбы, чека весовой: съёмка камерой, сжатие на телефоне (длинная сторона ≤ 1600 px, JPEG 0,72; в e2e 4,4 МБ → 0,2 МБ), штамп на снимке (время с часовым поясом, номер рейса, координаты ± точность). Сервер проверяет сигнатуру JPEG/PNG/WebP и лимит 4 МБ, считает SHA-256, кладёт файл в хранилище ядра (`orders/<id>/driver/<kind>/<client_event_id>.jpg`), пишет `telemetry_events(type=photo)` и `order_documents` (`photo_loading` / `photo_seal` / `weigh_photo`), чтобы фото попало в пакет 115-ФЗ (edo), а хэш чека весовой — в DLT.
- **GPS**: `watchPosition` → фильтр (точность ≤ 150 м, шаг ≥ 30 с и ≥ 40 м, при стоянке точка раз в 5 мин) → буфер → пачка в очередь (каждые 10 точек / 60 с / при сворачивании). Трекинг включается сам при принятии рейса, можно выключить.
- **Офлайн**: очередь событий и фото в IndexedDB (`rk-driver`: `queue`, `blobs`, `kv`) с `capturedAt` = момент нажатия/съёмки/замера. Доотправка: событие `online` (со сбросом бэкоффа), Background Sync (`rk-driver-sync`, работает и после закрытия вкладки), при открытии, при возврате на вкладку и каждые 30 с. Страница и SW не шлют одновременно (`navigator.locks`). Оптимистичный статус: пока «На погрузке» в очереди, карточка уже показывает следующую кнопку. Индикатор в шапке: «Нет сети N» / «Отправка» / «В очереди N» / «Отклонено N» / «Отправлено», экран очереди с попытками и ошибками.
- **Чистая логика очереди** — `public/driver/queue-core.js` (без IndexedDB/fetch/DOM, один файл для страницы, SW и node:test): порядок по `seq`; статусы одного рейса строго последовательно (следующий не уходит, пока предыдущий ждёт повтора или в полёте); лимиты пачки 50 шт./3 МБ; классификация ответа: сеть/5xx/429 → повтор с экспоненциальным бэкоффом 2 с…5 мин ±20 %, дубль/`already_done` → успех, 4xx → «отклонено» без вечного повтора, 401 → ждём повторного входа, попытки не тратятся; зависшие `sending` возвращаются; доставленные чистятся через сутки.
- **Идемпотентность**: `telemetry_events.client_event_id UNIQUE` (таблица ядра) + `INSERT … ON CONFLICT DO NOTHING`. Повтор того же `client_event_id` возвращает `duplicate` и не повторяет побочные эффекты: переход статуса, документ, событие, уведомление, начисление. Статус пишется в одной транзакции с переходом ядра (`orders.transition(…, {db, afterCommit})`).
- **Геозоны и простой** — на сервере, см. ниже. Итог пишется в `orders` (`loading_downtime_minutes`, `unloading_downtime_minutes`, `downtime_billable_minutes`, `downtime_kop`, `total_kop = фрахт + простой − штраф`).
- **Telegram-бот** — адаптер `adapters/telegram.mjs`, регистрируется как `adapters.notify` (заменяет мок ядра, интерфейс тот же) и `adapters.telegram`. Мок по умолчанию, бой — по `TELEGRAM_BOT_TOKEN`. Привязка по одноразовому invite-коду (24 ч): `/start КОД` → `users.telegram_chat_id`; `/stop` — отвязка. Уведомления: предложен рейс (`order.created` с водителем), резерв оплаты — примите рейс, назначение системой, смена статуса (заказчику — действия водителя, водителю — действия других), вход в геозону (таймер запущен), начисление простоя (водителю и заказчику), спор (`order.status_changed → dispute` и `dispute.opened`, без дублей). Журнал — `driver_notifications`. ПДн в бот не уходят: номер рейса, города, статус, суммы.
- **Ставка простоя** из справочника: хук `orders.beforeCreate` подставляет `price_corridors.downtime_rate_kop_per_hour` (по кузову и длине; таблица ядра, её правит pricing/админ), если ставку не задали; ставка фиксируется в рейсе. Радиус геозоны по умолчанию — `DRIVER_GEOFENCE_RADIUS_M` (500 м).
- **Симулятор поездки**: `src/modules/driver/sim/trip-sim.mjs` (детерминированный по seed трек: подъезд → стоянка на погрузке → дорога с окном «нет связи» на 35–60 % пути → стоянка на выгрузке → отъезд), CLI `sim/run.mjs` (ведёт себя как телефон: копит офлайн-точки и шлёт пачкой, пачку отправляет дважды для проверки идемпотентности), кнопка «Прогнать симуляцию» в карточке рейса (демо-режим) → `POST /api/driver/demo/simulate`.
- **Панель в кабинете ядра** `public/driver/order-panel.mjs`: принятие, GPS (сколько точек, сколько пришло с опозданием), простой по зонам и сумма, фото с временем съёмки.
- **Демо-данные** (`seed.mjs`, при DEMO_MODE): два рейса заказчика «УралМеталлТорг» водителю ИП Сафонов (Нижний Тагил → Екатеринбург, Екатеринбург → Челябинск) в статусе «Резерв денег». Резерв — системный переход с `meta.demo_reserve = true` **без холда в банке** (модуль payments о нём не знает). Отключить: `DRIVER_SEED_DEMO=0`.

## Геозоны без PostGIS
- Координаты — `double precision` WGS84 в `telemetry_events.lat/lon` и `orders.from_*/to_*`. Расстояние — haversine на сфере R = 6 371 008,8 м (`lib/geo.mjs`): на сотнях километров ошибка относительно эллипсоида < 0,5 %, на радиусе 100–2000 м — единицы метров, меньше погрешности GPS телефона. Для SQL-префильтра есть `boundingBox()`; выборка трека — по индексу `telemetry_order_type_idx (order_id, type, captured_at)` (миграция 030).
- Зона — круг: погрузка (`from_lat/lon`), выгрузка (`to_lat/lon`), радиус `orders.geofence_radius_m`.
- Вход — первая точка с расстоянием ≤ r. Выход — первая точка дальше r + 50 м (гистерезис гасит дребезг GPS на границе; точки в полосе r…r+50 сохраняют прежнее состояние). Точки с точностью хуже 150 м не учитываются. Выезд короче 10 мин (переставить машину) склеивается в один визит.
- Расчёт детерминированный: при каждой новой пачке пересчитывается весь трек рейса, отсортированный по времени устройства. Порядок прихода точек не влияет на результат — офлайн-пачка «вперемешку» и повтор пачки дают ту же сумму (покрыто тестом). Вход/выход пишутся в `telemetry_events` (`geofence_enter` / `geofence_exit`) с детерминированным UUID — повторный пересчёт не дублирует.
- **Разрывы трека — в пользу заказчика** (`DRIVER_GPS_MAX_GAP_MIN`, 30 мин): если телефон уснул в зоне и следующая точка пришла через часы уже снаружи, выходом считается время статуса, закрывающего этап («В пути» для погрузки, «Выгружен» для выгрузки), если оно попало в разрыв, иначе — последняя точка внутри. Разрыв «вслепую» не оплачивается.
- **Закрытие зоны статусом**: водитель нажал «Выгружен» и закрыл приложение — точки выхода нет. Открытый визит закрывается сам, когда этап закрыт статусом и точек в зоне нет дольше порога разрыва: выход = max(время статуса, последняя точка внутри). Пересчёт запускается после «В пути»/«Выгружен» (и при переходах другими ролями), по таймеру каждые `DRIVER_RECOMPUTE_SEC` (300 с) для рейсов с открытыми визитами и по `clock.advanced`.
- Для фонового трекинга со строгой точностью нужен нативный клиент (V1).

## Простой: правило начисления (всё — в env)
- Норматив — на каждую точку отдельно: 240 мин на погрузке и 240 мин на выгрузке (`orders.downtime_norm_minutes`, по умолчанию `DOWNTIME_NORM_MINUTES` ядра). `DRIVER_DEMURRAGE_SCOPE=per_trip` — один норматив на сумму простоя рейса.
- Сверхнормативные минуты округляются шагом 15 мин вверх («каждые начатые 15 минут»): `DRIVER_DEMURRAGE_ROUND_MIN`, `DRIVER_DEMURRAGE_ROUND_MODE=ceil|floor|nearest`. Ровно 4 ч 00 мин — 0 ₽, 4 ч 01 мин — 15 мин к оплате.
- Сумма = оплачиваемые минуты / 60 × ставка (`orders.downtime_rate_kop_per_hour`), до копейки, деньги в копейках.
- В сумму рейса идёт только **закрытый** визит (машина выехала из зоны). По открытому визиту карточка показывает прогноз и тикающий таймер, без начисления.
- Начисление хранится (`driver_order_state.accrued`) и меняется только на разницу; если поздние точки уточнили время выхода в меньшую сторону, уходит отрицательная корректировка (`correction: true`).
- **Оплаченный или отменённый рейс заморожен**: поздняя телеметрия сохраняется, но `orders.downtime_kop/total_kop` и события не меняются.
- **Сдвиг часов демо** (`POST /api/dev/clock`) двигает только прогноз и автозакрытие открытого визита: начисление считается по времени точек с устройства. Для показа простоя 4 ч+ — симулятор (кнопка в карточке или `sim/run.mjs`).
- Гонка двух одновременных пересчётов одного рейса может дать два одинаковых события — потребители делают upsert по `accrualId` с абсолютными значениями, поэтому сумма не удваивается.

## API (`/api/driver/*`, сессия ядра: cookie `rk_session` или `Bearer`)
| Метод и путь | Роли | Что делает |
|---|---|---|
| `GET /config` | любой вошедший | профиль, нормативы, типы фото, режим Telegram, `demoMode` |
| `GET /orders` | carrier, admin | рейсы водителя: статус, доступные действия, маршрут, груз, суммы |
| `GET /orders/:id` | customer, carrier, admin | карточка: + `downtime` (зоны, прогноз, начислено), `photos`, `timeline` |
| `POST /orders/:id/status` | carrier | `{action: accept\|arrive_loading\|depart\|unload, client_event_id, captured_at, lat?, lon?, accuracy?}` → `{result: ok\|duplicate, status, capturedAt}`; 409 `{code: invalid_transition\|not_accepted\|closed}` |
| `POST /orders/:id/photos` | carrier | `{client_event_id, kind: loading\|seal\|weigh\|unloading, captured_at, data_base64, lat?, lon?, width?, height?}` (тело до 8 МБ) |
| `POST /orders/:id/telemetry` | carrier | `{points: [{id\|client_event_id, lat, lon, accuracy?, speed?, heading?, ts\|captured_at}]}` (до 2000) → по каждой точке ok/duplicate/rejected + пересчёт простоя |
| `POST /sync` | carrier | пакет офлайн-очереди `{items: [{id, kind: status\|photo\|gps, orderId, capturedAt, payload}]}` → `{results: [{id, status, result, code, message}]}`; если статус рейса получил `retry`, следующие статусы этого рейса в пачке тоже `retry` (`blocked_by_previous`), а не «отклонено» |
| `GET /orders/:id/downtime` | customer, carrier, admin | сводка простоя |
| `GET /orders/:id/track` | customer, carrier, admin | GPS-трек (для карты и GPS-лога в пакете 115-ФЗ) |
| `GET /photos/:client_event_id` | customer, carrier, admin | файл фото (проверка доступа к рейсу) |
| `POST /orders/:id/recompute` | admin | пересчитать геозоны и простой |
| `GET /rates` | любой вошедший | справочник ставок простоя (из `price_corridors`) и правило округления |
| `POST /telegram/invite`, `GET /telegram/status`, `POST /telegram/unlink` | любой вошедший | привязка Telegram |
| `POST /telegram/webhook` | публичный | вебхук Bot API, заголовок `X-Telegram-Bot-Api-Secret-Token` |
| `POST /telegram/mock-start` | демо | имитация «/start КОД» в мок-режиме |
| `GET /notifications` | любой вошедший | журнал уведомлений (свои; админ — все) |
| `POST /demo/simulate` | carrier, admin, демо | `{orderId, loadingDwellMin?, unloadingDwellMin?}` — прогнать симулятор |

Время с устройства не принимается из будущего (больше 5 мин — заменяется временем сервера, флаг `clockClamped`) и старше 14 дней (`too_old`). Поле `telemetry_events.delayed` (ядро) отмечает доставленное позже 60 с.

## События
- `order.status_changed` — эмитит ядро при переходах водителя (`actor.role = carrier`, `opts.at` = время устройства).
- `telemetry.added`:
  - GPS-пачка: `{orderId, userId, type:'gps', count, clientEventIds, at, lastPoint, delayed, total_minutes, billable_minutes, loadingMinutes, unloadingMinutes, downtimeKop}`;
  - фото: `{orderId, type:'photo', client_event_id, at, sha256, payload:{kind:'weigh_photo'|'photo_loading'|'photo_seal', photoKind}, photo:{…, storageKey}, delayed}` — DLT берёт хэш чека весовой;
  - геозона: `{orderId, type:'geofence_enter'|'geofence_exit', client_event_id, at, payload:{zone:'loading'|'unloading'}, total_minutes, billable_minutes}` — выход из зоны погрузки DLT трактует как время погрузки.
- `demurrage.accrued` (вне общего списка контракта; на него уже подписаны payments и dlt) — по событию на каждую изменившуюся зону: `{orderId, number, accrualId:'demurrage:<orderId>:<zone>', event_id, zone, at (время выезда), minutes (оплачиваемые по зоне), amountKop (по зоне, абсолютная), zoneDwellMinutes, deltaKop, correction, total_minutes (весь простой рейса), billable_minutes (к оплате по рейсу), loadingMinutes, unloadingMinutes, downtimeKop (итог по рейсу), free_minutes/normMinutes, demurrage_rate_kop_per_hour, roundStepMinutes, scope, freightKop, penaltyKop, totalKop}`.
- Подписки модуля: `order.status_changed` (уведомления; принятие через общий `POST /api/orders/:id/transition` тоже засчитывается как «Принять»), `order.created`, `dispute.opened`.

## Хранение
- Ядро: `telemetry_events` (все события водителя, `client_event_id UNIQUE`, `captured_at` устройства, `received_at`, `delayed`), `order_documents` (фото), `orders` (колонки простоя, `total_kop`), `users.telegram_chat_id`.
- Миграция `db/migrations/030_driver.sql`: индекс `telemetry_order_type_idx` на `telemetry_events`; `driver_order_state` (принятие, сводки зон, начислено); `driver_tg_invites`; `driver_notifications`.

## Что мок
- Telegram: без `TELEGRAM_BOT_TOKEN` сообщения только в журнал и `outbox` (видны в `/api/notifications` ядра), привязка — через `/telegram/mock-start`. Боевой режим (`sendMessage`, вебхук, long polling) проверен на подменённом `fetch`, на живом Bot API — нет.
- Резерв денег у демо-рейсов — системный переход без банка.
- Хранилище фото — хранилище ядра (локальный S3-совместимый драйвер; бой — `STORAGE_DRIVER=s3` ядра).
- Фоновый GPS ограничен возможностями браузера (см. выше).

## Тесты и проверка
- `node --test tests/driver/*.test.mjs` — 59 тестов: геозоны (вход/выход, граница ровно по радиусу, гистерезис, склейка, порядок точек, точность, разрыв трека, закрытие по статусу), заморозка оплаченного рейса, блокировка статусов в пачке после retry, простой (порог, округление, копейки, per_zone/per_trip, дельта), переходы статусов, офлайн-очередь (`queue-core.js`), сервис на in-memory хранилище (идемпотентность статуса/фото/GPS без повторных событий, офлайн-пачка вперемешку, sync, симулятор, Telegram мок и бой с подменённым fetch), интеграция с ядром на PostgreSQL (своя БД `reisk_test_driver`; без PostgreSQL этот тест пропускается): сид, статусы через автомат ядра, sync, фото, геозона → `orders`, Telegram-мок, уведомления о назначении и споре, статика PWA.
- `node src/modules/driver/sim/run.mjs --base http://127.0.0.1:<порт>` — прогнан: 164 точки, 16 офлайн-точек доотправлены пачкой (`ok`), повтор пачки → `duplicate`; погрузка 308 мин → 75 мин к оплате.
- `BASE=http://127.0.0.1:<порт> node tests/driver/pwa.e2e.mjs` — настоящий Chrome (playwright-core): SW контролирует страницу; «Принять» онлайн; `context.setOffline(true)` → статус + 2 фото (4,4 МБ → 0,2 МБ) + GPS в очередь, «Нет сети 4»; перезагрузка без сети — оболочка из SW, очередь на месте; `setOffline(false)` → доотправка сама, на сервере «На погрузке» и 2 фото; повтор уже доставленных элементов → `duplicate`, дублей нет; симулятор; Telegram-мок; манифест и иконки; 1440 px. Снимки — `shots/driver/` (390 px + один 1440).
- **Не проверено**: Background Sync после закрытия вкладки (в e2e доотправку запускает событие `online`; регистрация `sync` есть, но фоновое срабатывание в headless Chrome не проверялось); живой Telegram Bot API; установка на реальный телефон по HTTPS.
- Проверено на ядре со всеми модулями (dlt, onboarding, pricing, driver, edo, payments) на своём стенде (порт 3135, своя БД `reisk_driver_dev`), не на общем :3106.
