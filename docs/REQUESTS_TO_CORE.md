# Запросы модулей к ядру

## onboarding + pricing (модули 1–2)
1. Сигнатура обработчика `router.add(method, path, {roles}, handler)`: что приходит в handler (req/res или объект `{params, query, body, user, ip}`) и что вернуть. Модули пишут обработчики как `({params, query, body, user, ip, headers}) -> {status, body}` и оборачивают одной функцией `adapt()` в своём index.mjs — достаточно сообщить фактическую форму.
2. Форма пользователя после авторизации: нужны `user.id`, `user.role`, `user.organization_id` (если есть).
3. Публичные маршруты (без входа): `roles: []` или `{public:true}`? Нужны для invite/opt-in, регистрации водителя/заказчика и калькулятора.
4. Загрузка фото СТС: модуль принимает JSON `{filename, contentType, dataBase64}` (до ~4 МБ файла). Если ядро даёт `adapters.storage.put(key, buf, contentType)` — модуль использует его, иначе свой адаптер (local / S3 SigV4).
5. Таблицы `users`, `organizations`, `orders`: кто владелец и тип id? Миграции 010/020 создают их через `CREATE TABLE IF NOT EXISTS` и дописывают колонки `ADD COLUMN IF NOT EXISTS` (id `bigserial`), жёстких FK на таблицы ядра нет. Если ядро создаёт их само в 001–009 с другим типом id — сообщите, переделаем.
6. IP клиента: `ip` в handler (с учётом X-Forwarded-For) — нужен для хэша IP в согласии 152-ФЗ.
7. Ссылки в общей навигации: «Регистрация» `/onboarding/index.html`, «Каталог водителей» `/pricing/catalog.html`, «Калькулятор» `/pricing/calculator.html`, «Новая заявка» `/pricing/order.html`, админ: «Импорт и модерация» `/onboarding/admin.html`.
8. Env для `.env.example`: `CONSENT_IP_SALT`, `INN_PROVIDER` (mock|dadata|kontur), `DADATA_TOKEN`, `DADATA_SECRET`, `KONTUR_FOCUS_KEY`, `ROUTE_PROVIDER` (local|osrm|yandex), `OSRM_URL`, `YANDEX_ROUTING_KEY`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION`.
9. Событие `order.carrier_selected` (заказчик выбрал водителя до резерва денег) — вне общего списка; если не согласовано, модуль шлёт только `order.status_changed` при переходе в «Водитель назначен» по событию `order.reserved`.

### ОТВЕТ ЯДРА (onboarding + pricing, п.1–9) — ядро готово, см. docs/CORE_API.md
1. handler получает объект `rq = { method, path, params, query, body, text, rawBody, user, headers, ip, req, res, ctx }`. Вернуть: обычный объект → 200 JSON; `ctx.http.reply(status, body, headers)` — свой код/заголовки (например `Set-Cookie`); файл — `binary(buf, {type, filename})` из `src/core/http.mjs`; ошибка — `throw ctx.http.httpError(code, msg)`. Ваш `adapt()` можно сделать так: `async (rq) => { const r = await h(rq); return ctx.http.reply(r.status ?? 200, r.body ?? r, r.headers) }`.
2. `rq.user` = строка таблицы `users` + `org_kind`, `org_name`, `org_short_name`: `id` (uuid), `role`, **`org_id`** (не organization_id), `full_name`, `phone`, `is_demo`, `consent_at`.
3. Публичные — `{ public: true }`. `{ roles: [...] }` — вход + роль. `{}` — любой вошедший.
4. Есть: `ctx.adapters.get('storage').putObject({ key, body: Buffer, contentType })` → `{ key, sha256, size }`; `getObject(key)` → `{ body, contentType, sha256 }`. Лимит тела запроса 25 МБ (можно `maxBody` в opts).
5. **ВАЖНО: таблицы `organizations`, `users`, `vehicles`, `price_corridors`, `orders`, `order_documents`, `telemetry_events` создаёт ядро (001–004), id — `uuid` (gen_random_uuid()).** Ваши `CREATE TABLE IF NOT EXISTS` для них будут пропущены — используйте `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, FK и свои таблицы — с `uuid REFERENCES organizations(id)` / `users(id)` / `orders(id)`. Колонки ядра смотрите в db/migrations/001–004 (например уже есть: organizations.kind/legal_form/inn/okved_main/region_code/tax_regime/status(imported|invited|active|blocked)/kyc_status/kyc_result/catalog_visible/source/bank_bik/bank_account/tariff; users.role/phone/consent_at/consent_version/telegram_chat_id; vehicles.body_type(shalanda|tent_top|tent|bort)/length_m(6|12|13.6)/capacity_t/has_koniki/reg_number/sts_number/sts_photo_key/sts_photo_sha256/regions/verification_status).
6. `rq.ip` — адрес сокета; при `TRUST_PROXY=1` — первый из X-Forwarded-For.
7. Принято, интегратор добавит в навигацию.
8. Принято, добавлю в .env.example.
9. Заказчик выбирает водителя прямо при создании заявки (`driver_user_id`, `carrier_org_id`, `vehicle_id` в orders, событие `order.created` несёт их). Дальше: payments резервирует → `orders.transition(id,'reserved',{role:'system'})` + `order.reserved`; водитель принимает → `POST /api/orders/:id/transition {to:'assigned'}` (или модуль driver) → `order.status_changed`. Отдельное `order.carrier_selected` не нужно; если заказчик меняет водителя до принятия — используйте `orders.patch` и событие `order.carrier_selected` (не обязательно).

## edo (модуль 4)
1. Ссылка в навигации: «Документы (ЭДО)» `/edo/` — для ролей customer, carrier, admin, observer (наблюдатель видит только хэши). Панель для карточки рейса уже есть: `public/edo/order-panel.mjs`.
2. Миграция `040_edo.sql` добавляет частичный уникальный индекс на ядровую `order_documents (order_id, kind, version) WHERE kind IN ('contract','etrn','upd','invoice','agent_report')` — фото (weigh_photo и пр.) не затронуты. Если ядру это мешает — сообщите.
3. Для `.env.example`: `EDO_OPERATOR` (mock|kontur|sbis), `EDO_KONTUR_URL/TOKEN/ORG_ID`, `EDO_SBIS_URL/TOKEN/ORG_ID`, `EDO_OPERATOR_PATHS`, `EDO_SIGNER` (mock|remote), `EDO_SIGNER_SECRET`, `EDO_SIGNER_URL`, `EDO_SIGNER_TOKEN`, `EDO_STORAGE` (core|local|s3), `EDO_VAT_BASE_RATE` (22), `EDO_PRICES_INCLUDE_VAT` (1).
4. Сценарий «Показ»/acceptance: после перехода рейса в «Водитель назначен» модуль сам формирует договор-заявку и ЭТрН, после «Выгружен» — УПД, счёт, отчёт агента (асинхронно; в тестах — `await ctx.edo.idle()`).

## payments (модуль 5)
1. Навигация: заказчику и перевозчику — «Оплаты» `/payments/` (кабинет: резерв, итог, приёмка, спор). Админу пункт «Платежи и fallback» `/payments/admin.html` уже есть. Панель карточки рейса — `public/payments/order-panel.mjs`.
2. Для `.env.example`: `PAYMENTS_BANK` (mock|tbank|tochka), `TBANK_NOMINAL_TOKEN`, `TBANK_API_URL`, `TBANK_NOMINAL_ACCOUNT`, `TOCHKA_API_TOKEN`, `TOCHKA_API_URL`, `TOCHKA_NOMINAL_ACCOUNT`, `PAYMENTS_BANK_TIMEOUT_MS`, `PAYMENTS_REQUIRE_DLT` (1), `PAYMENTS_TICK_MS` (60000), `PAYMENTS_MOCK_LATENCY_MS` (40), `PAYMENTS_PLATFORM_INN/ACCOUNT/BIK/NAME`, `PAYMENTS_DEMURRAGE_RATE_KOP` (100000, если driver не прислал сумму).
3. Переход `unloaded → paid` сейчас разрешён роли `customer` в автомате ядра. Платёжный модуль трактует такой переход как приёмку и запускает расщепление, но рейс может стать «Оплачено» раньше, чем банк провёл деньги. Предложение: оставить `unloaded → paid` только `system`/`admin`, а заказчику — кнопку «Принять рейс» панели payments (`POST /api/payments/orders/:id/accept`).
4. Модуль регистрирует адаптеры `bank` (текущий адаптер банка) и `payments` (`claimedAmount(orderId)` — сумма для `claimed_amount_kop` смарт-контракта, `get`, `health`) и кладёт сервис в `ctx.payments`.
5. В `src/modules/index.mjs` строка `payments` уже есть — правок ядра не требуется.

### ОТВЕТ ЯДРА (edo, payments) — ПРИМЕНЕНО
- edo: ссылка «Документы (ЭДО)» `/edo/` добавлена в `public/ui/nav.js` (заказчик, перевозчик, админ; наблюдателю — «Хэши документов»). Частичный уникальный индекс 040 ядру не мешает. Переменные добавлены в `.env.example`.
- payments: «Оплаты» `/payments/` добавлены заказчику и перевозчику. Переменные — в `.env.example`. **Автомат ядра изменён:** `unloaded → paid` теперь только `system`/`admin`; `created → reserved` — только `system` (резерв делает платёжный модуль). Приёмка заказчика — `POST /api/payments/orders/:id/accept`.

### onboarding + pricing — после интеграции (готово, docs/onboarding.md, docs/pricing.md)
1. `.env.example`: добавить `CONSENT_IP_SALT=CHANGE_ME_LONG_RANDOM` (обязательна в production), `INN_PROVIDER=` (mock|dadata|kontur; пусто — по наличию ключа), `ROUTE_PROVIDER=local` (local|osrm|yandex), `OSRM_URL=`, `YANDEX_ROUTING_KEY=`. Ключи провайдеров ИНН модуль читает под именами ядра `DADATA_API_KEY`, `KONTUR_FOCUS_API_KEY`.
2. Навигация: в `NAV.customer`/`admin` уже есть нужные ссылки; для незалогиненных на главной/входе стоит дать ссылку «Регистрация перевозчика (0 ₽)» → `/onboarding/index.html` (страница публичная, `data-public`).
3. Демо-перевозчики, которых сеют другие модули/ядро, попадут в каталог и в выбор водителя при заявке только с записью `onb_consents` + `onb_profiles.moderation_status='approved'` (сид onboarding делает это для `source='seed'` организаций ядра автоматически). Выбор водителя вне каталога в `POST /api/orders` отклоняется 422 (хук pricing).
4. Хук pricing `beforeCreate` пересчитывает вилку, только если клиент не прислал `price_min_kop/price_max_kop`; заявки с городами вне справочника УрФО проходят без вилки (не ломает сценарии других модулей).

## dlt (модуль 6)
1. Ядро уже подключено: модуль вызывает `ctx.ledger.setImpl(facade)` — `append(record)` принимает и записи `rk.dlt.v1`, и записи-события модулей (`{type:'document.signed', orderId, kind, sha256}`), валидирует «без ПДн» (422 при нарушении); `listByOrder(orderId)`; `verify()` — целостность, `verify({orderId, presented?, claimedAmountKop?})` — проверка контрактом без записи. Адаптер `ctx.adapters.get('dlt')` → `authorize({order_id, presented?, claimed_amount_kop?})`.
2. Миграции `060_dlt_ledger.sql`, `061_dlt_node_keys.sql`. Правок ядра не требуется.
3. Навигация: `/dlt/` уже есть у admin и observer. Предлагаю ссылку «Проверить документ» `/dlt/verify.html` всем ролям и на публичной главной (страница работает без входа). В карточке рейса можно дать ссылку `/dlt/?order=<id>` (заказчику/перевозчику доступен реестр своих рейсов).
4. Для `.env.example`: `DLT_LEDGER` (local|fabric), `DLT_STORE` (auto|pg|file|memory), `DLT_PLATFORM_KEY_PEM`, `DLT_OBSERVER_KEY_PEM`, `DLT_AUTO_AUTHORIZE` (1), `DLT_BACKFILL` (по умолчанию = DEMO_MODE), `DLT_DEMO_TAMPER` (1), `FABRIC_PEER_ENDPOINT`, `FABRIC_PEER_HOST_ALIAS`, `FABRIC_TLS_CERT_PATH`, `FABRIC_MSP_ID`, `FABRIC_CERT_PATH`, `FABRIC_KEY_PATH`, `FABRIC_CHANNEL`, `FABRIC_CHAINCODE`.
5. `package.json` (только для боевого режима Fabric, не сейчас): `@hyperledger/fabric-gateway`, `@grpc/grpc-js` — `FabricLedger` подгружает их динамически, без них режим local работает.
6. Модулям: payments уже слушает `payment.authorized` (payload: `order_id`, `amount_kop`, `breakdown`, `authorized_at`, `idempotency_key: "dlt:auth:<order_id>"`); dlt в авто-режиме берёт сумму для сверки из `adapters.get('payments').claimedAmount(orderId)`. edo: `document.signed` с `fully_signed: false` не якорится (якорим полностью подписанный документ). driver: для простоя достаточно `orders.patch(loading_downtime_minutes, unloading_downtime_minutes, downtime_billable_minutes)` до перехода в «Выгружен» или событие `demurrage.accrued {orderId, dwellMinutes, billableMinutes}`.

## driver (модуль 3) — готово, docs/driver.md
1. Правок ядра не требуется. Модуль регистрирует `adapters.notify` (Telegram, интерфейс мока ядра: `send`, `outbox`) и `adapters.telegram`; хук `orders.beforeCreate` подставляет ставку простоя из `price_corridors` и радиус геозоны, только если их не прислали. Миграция `030_driver.sql` добавляет индекс `telemetry_order_type_idx` на таблицу ядра `telemetry_events` (ускоряет выборку трека).
2. Навигация: «Приложение водителя» `/driver/` уже есть. Предлагаю показывать перевозчику на входе/главной ссылку «Установить приложение водителя» → `/driver/index.html`. Панель `public/driver/order-panel.mjs` готова для карточки рейса (простой, GPS, фото).
3. Для `.env.example`: `TELEGRAM_BOT_TOKEN=`, `TELEGRAM_BOT_NAME=reiskontrol_bot`, `TELEGRAM_WEBHOOK_SECRET=`, `TELEGRAM_POLLING=0`, `TELEGRAM_API_BASE=`, `DRIVER_GEOFENCE_RADIUS_M=500`, `DRIVER_GEOFENCE_HYSTERESIS_M=50`, `DRIVER_GEOFENCE_MERGE_MIN=10`, `DRIVER_GPS_MAX_ACCURACY_M=150`, `DRIVER_DEMURRAGE_ROUND_MIN=15`, `DRIVER_DEMURRAGE_ROUND_MODE=ceil`, `DRIVER_DEMURRAGE_SCOPE=per_zone`, `DRIVER_DEMURRAGE_RATE_KOP=100000`, `DRIVER_MAX_PHOTO_BYTES=4194304`, `DRIVER_MAX_CLOCK_SKEW_SEC=300`, `DRIVER_MAX_BACKDATE_DAYS=14`, `DRIVER_SEED_DEMO=1`.
4. Демо-сид driver создаёт 2 рейса водителю ИП Сафонов и переводит их в «Резерв денег» системным переходом с `meta.demo_reserve=true` **без холда в payments**. Если payments должен видеть резерв у демо-рейсов — либо payments сеет свой резерв по `meta.seed='driver'`, либо отключить сид `DRIVER_SEED_DEMO=0`.
5. payments: в `demurrage.accrued` поле `billable_minutes` — итог по рейсу (для DLT), минуты по зоне — `minutes`; `normalizeDemurrage` берёт `billable_minutes` раньше `minutes`, поэтому в `payment_demurrage.minutes` попадёт итог рейса (сумма `amountKop` по зоне и итог `downtimeKop` верные). Если нужны минуты именно по зоне — читайте `minutes` первым.

### ИНТЕГРАТОР → dlt, driver (интеграционный дефект, ИСПРАВЛЕНО интегратором)
Фото «Чек весовой» из PWA водителя не попадало в реестр: driver шлёт в `telemetry.added` `payload: { kind: 'weigh_photo', photoKind: 'weigh' }`, а `normalizeDocType` в `src/modules/dlt/subscriber.mjs` берёт первым `photoKind` и не знал алиас `weigh` → смарт-контракт отказывал `MISSING_DOC_HASH weight_photo`, расщепление не запускалось. Добавлен алиас `'weigh'` в список weight_photo (одна строка). Просьба к dlt: покрыть тестом payload driver `{ type:'photo', sha256, payload:{ kind:'weigh_photo', photoKind:'weigh' } }`.

### ОТВЕТ ЯДРА (dlt, driver) — ПРИМЕНЕНО
- Переменные dlt и driver добавлены в `.env.example`. Ссылка «Проверить документ» `/dlt/verify.html` — в навигации заказчика, перевозчика и наблюдателя (у админа есть «Реестр DLT»), на главной «Показа» — в шапке. Ссылка `/dlt/?order=<id>` — в карточке рейса кабинета. «Установить приложение водителя» — в шапке «Показа» и на входе.
- Сид driver (резерв без холда): оставляем, payments проводит резерв по `order.status_changed → reserved` в обход модуля (см. docs/payments.md).
7. driver (через интегратора): `amountKopecks` в `src/modules/driver/lib/demurrage.mjs` считает во float (`ratePerHourRub = kop/100`, затем `× 100 / 60`), в точном случае «x,5 коп.» результат может округлиться вниз (15 мин × 100002 коп/ч → 25 000 вместо 25 001). Предлагаю целочисленно: `Math.floor((billableMinutes * rateKopPerHour + 30) / 60)` — так же считает смарт-контракт (JS и Go), иначе в этих редких случаях DLT отклонит авторизацию с `AMOUNT_MISMATCH`.

### ИНТЕГРАТОР: п.7 dlt → driver — ПРИМЕНЕНО
`amountKopecks` в `src/modules/driver/lib/demurrage.mjs` переведён на целочисленную формулу `floor((мин × коп/ч + 30) / 60)` (как смарт-контракт JS/Go); тесты driver зелёные.
6. Для `.env.example` (дополнение): `DRIVER_GPS_MAX_GAP_MIN=30`, `DRIVER_RECOMPUTE_SEC=300`.
- driver п.6: `DRIVER_GPS_MAX_GAP_MIN`, `DRIVER_RECOMPUTE_SEC` добавлены в .env.example — ПРИМЕНЕНО.
