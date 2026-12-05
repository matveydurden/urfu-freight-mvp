# Модуль 6 · dlt — приватный DLT-слой «строго без ПДн»

ТЗ, модуль 6: в реестр пишутся только `order_id`, SHA-256 хэши ЭТрН/УПД/фото весов, время погрузки/выгрузки, минуты простоя, итоговая сумма и статус; смарт-контракт проверяет хэши и формулу «фрахт + простой − штраф» и отправляет сигнал PaymentAuthorized платёжному модулю.

Hyperledger Fabric 2.5 в этой среде развернуть нельзя (нет docker), поэтому реестр работает через интерфейс **LedgerAdapter** с двумя реализациями:

| Реализация | Статус | Включение |
|---|---|---|
| `LocalLedger` | **работает** (по умолчанию). Узел платформы + узел-наблюдатель (банк/страховая), append-only блоки с `prev_hash`, SHA-256, подпись Ed25519 (`node:crypto`), реплика наблюдателя с его подписью (endorsement), обнаружение подмены, хранение в PostgreSQL (или файлы/память) | `DLT_LEDGER=local` |
| `FabricLedger` | **заготовка**: реальный клиент `@hyperledger/fabric-gateway` + готовый chaincode на Go (`chaincode/reiskontrol`), здесь не запускается | `DLT_LEDGER=fabric` + `FABRIC_*` (см. `docs/FABRIC.md`) |

## Что сделано

- **Схема записи `rk.dlt.v1`** (`src/modules/dlt/record-schema.mjs`) — allowlist. Виды записей и поля:

  | kind | поля (кроме общих `schema, kind, order_id, at, source_event?`) |
  |---|---|
  | `terms` | `freight_kop`, `demurrage_rate_kop_per_hour?`, `free_minutes?`, `penalty_kop?` — числовые параметры формулы (не ПДн) |
  | `document` | `doc_type` ∈ {`etrn`, `upd`, `weight_photo`}, `doc_hash` (SHA-256) |
  | `status` | `status` — коды автомата ядра: created, reserved, assigned, loading, in_transit, unloaded, paid, dispute, cancelled |
  | `loading` / `unloading` | `loaded_at` / `unloaded_at` (ISO UTC) |
  | `demurrage` | `demurrage_minutes` (фактический простой), `billable_minutes?` (сверх норматива по правилам модуля 3), `loading_billable_minutes?`, `unloading_billable_minutes?` (то же по точкам) |
  | `authorization` | `amount_kop`, `freight_kop`, `demurrage_kop`, `penalty_kop`, `billable_minutes`, `contract_version` |
  | `rejection` | `reason_codes[]`, `contract_version` |

  Свободного текста нет: каждое поле — enum, SHA-256, ISO-время или целое ≥ 0 (копейки/минуты). Лишнее поле → `FIELD_NOT_ALLOWED`, поле с «говорящим» именем (`driver_name`, `phone`, `inn`, `address`, `plate`…) → `PII_FIELD`. Дополнительно все строки (кроме SHA-256 и UUID) проходят **детектор признаков ПДн**: ФИО (в т.ч. «Иванов И.И.», отчества), телефон, ИНН физлица (с контрольной суммой) и любые цифровые последовательности ≥ 9 (ИНН/СНИЛС/паспорт/счёт), e-mail, адрес, госномер (кириллица и латинские двойники), любая кириллица/пробелы. **Значение ПДн никогда не попадает в текст ошибки или лог** — только поле и тип признака. Отказ — `DltValidationError` (HTTP 422), блок не создаётся.
- **Цепочка** (`chain.mjs`): блок = `{index, timestamp, prev_hash, record_hash, idempotency_key, signer, hash, signature, record}`; `record_hash = SHA-256(канонический JSON записи)`, `hash = SHA-256(канонический заголовок)`, подпись Ed25519 над `hash`. Канонический JSON — ключи по алфавиту, только безопасные целые (портируемо на Go). Идея та же, что `buildEventChain` исходного MVP, но без ФИО/текстов событий и с подписями.
- **Узлы** (`adapters/local.mjs`): `LocalLedger` (платформа) сериализует запись (один блок за раз), сразу реплицирует блок наблюдателю. `ObserverNode` проверяет каждый блок открытым ключом платформы, `prev_hash`, индекс и пересчитанные хэши; невалидный/форкнутый блок не принимает и пишет тревогу; к принятому добавляет свою подпись `endorsement`. `verifyIntegrity()` проверяет обе цепочки и сверяет реплики поблочно: `RECORD_HASH_MISMATCH`, `BLOCK_HASH_MISMATCH`, `PREV_HASH_MISMATCH`, `BAD_SIGNATURE`, `UNKNOWN_SIGNER`, `INDEX_GAP`, `BAD_ENDORSEMENT`, `HASH_DIVERGENCE`, `MISSING_ON_OBSERVER` (отставание — не подмена), `MISSING_ON_PLATFORM`. Ловится и правка строки в БД, и «инсайдер с ключом», переподписавший хвост цепочки (у платформы всё сходится, но реплика наблюдателя расходится). `healFromObserver()` — восстановление расходящихся блоков из валидной реплики.
- **Реестр открытых ключей** (`keys.mjs`, таблица `dlt_node_keys`): `signer = "<node>:<fingerprint>"`, все версии ключей хранятся рядом с блоками — потеря/ротация приватного ключа не ломает проверку прошлых блоков; блок, подписанный ключом вне реестра, — `UNKNOWN_SIGNER`. Приватные ключи: `DLT_PLATFORM_KEY_PEM` / `DLT_OBSERVER_KEY_PEM` (PKCS#8 PEM или base64) или файлы `data/dlt/keys/<node>.pem` (0600, генерируются при первом старте).
- **Персистентность**: `DLT_STORE=auto` (по умолчанию) → PostgreSQL, если есть таблица `dlt_blocks`, иначе файлы `data/dlt/<node>.chain.jsonl` (fsync на каждую запись), иначе память. В PG таблица защищена триггером append-only: `UPDATE/DELETE` запрещены; исключение — демо подмены/восстановления, которое явно выставляет `dlt.allow_rewrite=on` в рамках одного запроса.
- **Идемпотентность**: `idempotency_key = SHA-256("idem:" + ключ события)` или `SHA-256(канонической записи)`; повтор → тот же блок, `duplicate: true`. Плюс дедупликация по состоянию: тот же хэш документа / тот же статус второй раз не пишутся. Параллельные одинаковые записи сериализуются (тест на 8 одновременных).
- **Смарт-контракт** (`contract.mjs`) — чистая детерминированная функция, 1:1 портирована в Go (`chaincode/reiskontrol/logic`), общие тест-векторы `chaincode/reiskontrol/testdata/formula_vectors.json` гоняются и в node:test, и в go test.
  - Формула (копейки, только целые): `billable = billable_minutes модуля 3, иначе max(0, простой − норматив)`; `простой_коп = floor((billable × ставка_коп_в_час + 30) / 60)` — поминутно, до копейки, **половина вверх**; если известны минуты по точкам (погрузка/выгрузка) — округляется **каждая точка отдельно и суммируется**, ровно как `calcDemurrage` модуля driver (`scope=per_zone`); иначе было бы расхождение в 1 коп. с платёжным модулем, который берёт сумму у driver (пример в тест-векторах: 15+15 мин × 1000,01 ₽/ч = 25 000 + 25 000, а не 50 001). `итог = фрахт + простой − штраф`. Лимиты: суммы ≤ 10¹² коп, минуты ≤ 100 000 — без переполнения и в JS (BigInt для произведения), и в Go (int64).
  - Проверки: статус `unloaded` (иначе `STATUS_NOT_UNLOADED` / `DISPUTED` / `ALREADY_PAID` / `CANCELLED`); наличие хэшей ЭТрН, УПД, фото весов (`MISSING_DOC_HASH`); совпадение с предъявленными хэшами (`HASH_MISMATCH`) и с репликой наблюдателя (`REPLICA_MISMATCH`); время погрузки/выгрузки (`TIMELINE_MISSING` / `TIMELINE_INVALID`); условия (`MISSING_TERMS`); минуты к оплате ≤ фактического простоя (`DEMURRAGE_INCONSISTENT`); штраф ≤ фрахт + простой (`PENALTY_EXCEEDS_AMOUNT`); сумма платёжного модуля = формуле (`AMOUNT_MISMATCH`). Все причины собираются сразу.
  - Успех → запись `authorization` + событие **`payment.authorized`**. Повтор — идемпотентно возвращает прежнее решение без нового сигнала. Отказ → запись `rejection` с кодами причин и событие `dlt.authorization_rejected`.
- **Подписчик событий ядра** (`subscriber.mjs`, `service.mjs`): из payload (в котором бывают ФИО, телефоны, адреса — строка `orders` целиком) извлекаются только разрешённые поля. Авто-режим: как только рейс выгружен и все условия выполнены — контракт вызывается сам (сначала «вхолостую», чтобы не плодить отказы, пока документы ещё подписываются). Перед вызовом условия и простой подтягиваются из строки заказа ядра (payments пишет штраф через `orders.patch` без события). Сумма для сверки берётся у платёжного модуля (`ctx.adapters.get('payments').claimedAmount`); если не сходится только сумма — пишется один отказ `AMOUNT_MISMATCH` (без повторов), повторная попытка — по `payments.accepted` и следующим событиям рейса.
- **Отставание наблюдателя**: если репликация блока не дошла, следующая запись видит `INDEX_GAP` и докачивает наблюдателю пропущенные блоки (`catchUp`).
- **Фасад для `ctx.ledger`** (`core-facade.mjs`): `ledger.append(record)` принимает и «родные» записи, и записи-события других модулей (`{type:'document.signed', orderId, kind, sha256}`), приводит к схеме и валидирует; `listByOrder`, `verify()` (целостность) / `verify({orderId, presented?, claimedAmountKop?})` (проверка контрактом без записи).
- **Дозапись (backfill)**: при старте в DEMO_MODE (или `DLT_BACKFILL=1`, или `POST /api/dlt/backfill`) текущее состояние рейсов ядра и подписанные документы записываются в реестр (идемпотентно).
- **UI**: `/dlt/` — обозреватель для наблюдателя/админа: узлы (высота, head, отпечаток ключа), проверка целостности с подсветкой расхождений (хэш платформы красным, наблюдателя зелёным, строки блоков красные), поиск по `order_id` (состояние рейса, хэши документов, вердикт контракта и формула), цепочка с переключением «узел платформы / реплика наблюдателя», раскрытие блока в JSON; админу — демо подмены и восстановления. `/dlt/verify.html` — **проверка документа любым участником, без входа**: SHA-256 считается в браузере (WebCrypto, а на http://<IP> — встроенная реализация), на сервер уходит только хэш. Адаптив 390/1440 проверен.

## API

| Метод | Путь | Роли | Что |
|---|---|---|---|
| GET | `/api/dlt/status` | все вошедшие | узлы, высоты, head, отпечатки, реестр открытых ключей, схема, версия контракта, статистика подписчика |
| GET | `/api/dlt/blocks?from&limit&node=observer` | observer, admin | блоки (по умолчанию последние 50); `node=observer` — реплика наблюдателя |
| GET | `/api/dlt/integrity` | observer, admin | проверка обеих цепочек + сверка реплик: `{ok, tampered, platform, observers, divergences}` |
| GET | `/api/dlt/orders/:orderId` | observer, admin; customer/carrier — только свои рейсы | блоки рейса с отметкой `replica_match`, свёрнутое состояние, `contract_preview` (холостой прогон контракта) |
| GET | `/api/dlt/verify?sha256=` | **публично** | где заякорен хэш: `order_id`, тип документа, время подписи/записи, блок, подтверждение наблюдателя |
| POST | `/api/dlt/records` | admin | ручная запись `rk.dlt.v1` (+`idempotency_key`); ПДн → 422 |
| POST | `/api/dlt/orders/:orderId/authorize` | admin | ручной вызов контракта `{presented?: {etrn, upd, weight_photo}, claimed_amount_kop?}`; 200 — авторизовано, 409 — отказ с причинами |
| POST | `/api/dlt/demo/tamper` | admin, DEMO_MODE | `{index, mode: 'raw'|'resign'}` — подмена блока на узле платформы (отключить: `DLT_DEMO_TAMPER=0`) |
| POST | `/api/dlt/demo/heal` | admin, DEMO_MODE | восстановление из реплики наблюдателя |
| POST | `/api/dlt/backfill` | admin | дозапись текущего состояния рейсов ядра |

Для модулей (внутри процесса): `ctx.adapters.get('dlt')` → `{ authorize({order_id, presented?, claimed_amount_kop?}), handleEvent(type, payload), ledger, stats }`; `ctx.ledger` — фасад (см. выше).

## События

Слушает: `order.created`, `order.reserved` (условия: фрахт, ставка и норматив простоя, штраф — из `payload.order`), `order.status_changed` (статус; `in_transit` → время погрузки, `unloaded` → время выгрузки; простой и штраф из строки заказа), `document.signed` (ЭТрН/УПД/фото весов; частично подписанный — `fully_signed: false` — не якорится), `demurrage.accrued` (`dwellMinutes`/`total_minutes`, `billableMinutes`), `telemetry.added` (фото весов с `sha256`, выезд из геозоны погрузки, минуты простоя), `dispute.opened` (→ `dispute`), `payment.settled` (→ `paid`).

Шлёт:
- `payment.authorized` — `{order_id, amount_kop, amount_rub, breakdown: {freight_kop, demurrage_kop, penalty_kop, billable_minutes}, doc_hashes, contract_version, authorized_at, ledger, block_index, block_hash, idempotency_key: "dlt:auth:<order_id>"}`. Ровно один раз на рейс.
- `dlt.authorization_rejected` — `{order_id, reasons: [коды], block_index, at}` (вне общего списка, пространство имён модуля).

## Миграции
- `060_dlt_ledger.sql` — `dlt_blocks` (обе реплики, `node_id`), индексы, триггер append-only.
- `061_dlt_node_keys.sql` — реестр открытых ключей узлов.

## Переменные окружения
`DLT_LEDGER` (local|fabric), `DLT_STORE` (auto|pg|file|memory), `DLT_PLATFORM_KEY_PEM`, `DLT_OBSERVER_KEY_PEM`, `DLT_PLATFORM_NODE_ID` (platform), `DLT_OBSERVER_NODE_ID` (observer), `DLT_AUTO_AUTHORIZE` (1), `DLT_BACKFILL` (по умолчанию = DEMO_MODE), `DLT_DEMO_TAMPER` (0 — выключить демо подмены); для Fabric — `FABRIC_*` из `docs/FABRIC.md`.

## Тесты
`node --test tests/dlt/*.test.mjs` — 44 теста:
- `schema-pii` — allowlist, форматы, отказ на ФИО/телефон/ИНН физлица/e-mail/адрес/госномер, ПДн не утекает в текст ошибки, нет ложных срабатываний на UUID и SHA-256;
- `contract` — общие тест-векторы формулы (граничные: ровно норматив, +1 минута, половина копейки, переполнение, отрицательный итог), сверка округления с модулем driver, все причины отказа, идемпотентность;
- `chain` — подмена записи → обнаружение и восстановление, переподписанный хвост → расхождение с наблюдателем, выпавший блок и чужая подпись, отказ наблюдателя принять подлог/форк, отставание ≠ подмена, идемпотентная и параллельная запись, персистентность в файлы, ротация ключей;
- `subscriber` — события ядра с ПДн → записи без ПДн, сквозной сценарий до `payment.authorized` (ровно один раз), спор блокирует, фасад `ctx.ledger`, частичная подпись, расхождение суммы с платёжным модулем;
- `api` — с ядром и PostgreSQL: PG-хранилище, события ядра → блоки → сигнал, публичная проверка хэша, RBAC, 422 на ПДн, триггер append-only, подмена → обнаружение → восстановление;
- `e2e-payments` — с настоящим модулем payments: простой по двум точкам (payload как у driver) + штраф до выгрузки → `payment.authorized` ровно один раз и с суммой, равной `claimedAmount` платёжного модуля → payments принимает авторизацию без расхождения → приёмка → расщепление → «Оплачено»;
- `sha256-fallback` — запасной SHA-256 страницы проверки = `node:crypto`.
- в `contract` дополнительно — паритет с `calcDemurrage` модуля driver по точкам (кроме точных «половина копейки», см. ниже).

Go: `cd chaincode/reiskontrol/logic && go test ./...` (офлайн: формула по тем же векторам, ПДн, контракт) и `cd chaincode/reiskontrol && go test ./...` (chaincode на MockStub; нужна сеть для загрузки модулей; прогнан, зелёный).

## Что мок / заготовка
- Сеть Fabric не развёрнута: `FabricLedger` и chaincode готовы, но в этой среде не подключались к peer. Узел-наблюдатель в `LocalLedger` живёт в том же процессе и той же БД (отдельный `node_id` и ключ); в бою его реплика — у банка/страховой (свой peer).
- Демо подмены/восстановления — только для показа (DEMO_MODE).
- Известное расхождение у соседа: `amountKopecks` модуля driver считает во float (`ставка_₽ × 100`), поэтому в точном случае «x,5 коп.» может округлить вниз (например 15 мин × 1000,02 ₽/ч → 25 000 вместо 25 001). Контракт тогда честно отклонит `AMOUNT_MISMATCH`. Запрос модулю driver — в `docs/REQUESTS_TO_CORE.md`.
- В режиме Fabric сигнал `payment.authorized` идёт только из события chaincode (без дубля из сервиса).
