# API ядра для модулей (src/core) — ГОТОВО (`src/core/READY`)

**Порт:** :3104 и :3105 заняты чужими процессами → сервер v1 по умолчанию на **:3106** (`PORT` из env).
**Node 22:** `node --test tests/<имя>/` с каталогом НЕ работает — запускайте `node --test tests/<имя>/*.test.mjs`. `npm test` = `node --test "tests/**/*.test.mjs"`.
**БД:** PostgreSQL 16, 127.0.0.1:5544, роль `reisk_app` (без superuser, CREATEDB), dev-БД `reisk_mvp`. Тесты — своя БД на модуль через хелпер (см. ниже). PostGIS нет — геозоны считаем haversine в JS.
**Роли:** `customer`, `carrier`, `admin`, `observer` (+ `system` — только как actor во внутренних вызовах автомата статусов).

## Модуль
```js
// src/modules/<имя>/index.mjs
export default {
  name: '<имя>',
  async register(ctx) { /* маршруты, подписки, адаптеры */ },
  async seed(ctx) {},   // необязательно: демо-данные (вызывается при DEMO_MODE и в тестах)
  async start(ctx) {},  // необязательно: планировщики (setInterval) — после регистрации всех модулей
  async stop(ctx) {},   // необязательно: остановить таймеры
};
```
Порядок загрузки — `ORDER` в `src/modules/index.mjs` (dlt первым). Миграции модуля — `db/migrations/<NNN>_<имя>_*.sql` в своём диапазоне; ядро применяет все файлы по порядку имени один раз (таблица `schema_migrations`). Таблицы ядра 001–004 — см. `db/migrations/00*.sql` (organizations, users, sessions, otp_codes, audit_log, vehicles, price_corridors, orders, order_status_history, order_documents, telemetry_events). Добавлять колонки в таблицы ядра можно своей миграцией `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`.

## ctx
| Поле | Что это |
|---|---|
| `router.add(method, path, opts, handler)` | `path` с параметрами `/api/x/:id`. `opts`: `{ roles: [...] }` — нужен вход и роль; `{ public: true }` — без входа; `{}` — любой вошедший; `demoOnly`, `maxBody` (байт, по умолчанию 25 МБ). |
| handler `async (rq) => ...` | `rq = { method, path, params, query, body (JSON), text (не-JSON тело), rawBody (Buffer), user, headers, ip, req, res, ctx }`. `rq.user` — строка `users` + `org_kind`, `org_name`. Вернуть объект → 200 JSON. `ctx.http.reply(201, obj, headers)`; файл — `import { binary } from '../../core/http.mjs'` → `binary(buf, { type, filename })`. Ошибка — `throw ctx.http.httpError(403, 'текст')`. |
| `auth` | `requireRole(rq, ...roles)`, `assertCan(rq, action)`, `definePermission(action, roles)`, `assertOrderAccess(rq, order)` (заказчик — своя орг., перевозчик — `driver_user_id`/`carrier_org_id`, админ — все, наблюдатель — 403), `canAccessOrder(user, order)`, `createSession(userId)` → `{ token, cookie }` (поставить `Set-Cookie: cookie`), `publicUser(u)`, `sha256(s)`. |
| `db` | `query(sql, params)` (pg result), `one`, `many`, `tx(async (t) => ...)` (t — тот же интерфейс). int8/numeric → Number. Деньги — копейки (bigint). |
| `events` | `on(type, fn)`, `await emit(type, payload)`. Имена: `order.created`, `order.status_changed` `{orderId, order, from, to, actor, reason}`, `order.reserved`, `telemetry.added`, `document.signed`, `payment.authorized`, `payment.settled`, `dispute.opened`, `fallback.triggered`, `clock.advanced`. Ошибка подписчика логируется и не роняет эмиттер. |
| `orders` | `get(id)`, `getForUser(id, rq)`, `listForUser(user, {status, sandbox})`, `create(data, actor)`, **`transition(orderId, to, actor, opts)`** — единственный способ менять статус (проверка автомата `src/core/status.mjs`, история, таймстемпы `reserved_at…paid_at`, `auto_accept_at = unloaded_at + AUTO_ACCEPT_HOURS`, событие `order.status_changed`). `actor = { id, role }` или `{ role: 'system' }`. `opts = { reason, patch: {колонки}, expectedStatus, at, db: tx, afterCommit: [] }`. `patch(orderId, fields)`, `history(id)`, `view(order, user)`, `addHook('beforeCreate'|'afterCreate'|'beforeTransition', fn)`. |
| `adapters` | реестр: `register(name, impl)`, `get(name)`, `has(name)`. Ядро регистрирует `storage` (локальное S3-совместимое: `putObject({key, body, contentType})` → `{key, sha256, size}`, `getObject(key)` → `{body, contentType, sha256}`, `headObject`, `deleteObject`, `listObjects(prefix)`) и `notify` (мок: `send({ userId, text, orderId, kind })`, `outbox()`). Модуль может зарегистрировать свою реализацию поверх (например, Telegram или S3/MinIO). |
| `ledger` | прокси DLT: модуль dlt вызывает `ledger.setImpl(impl)`; остальные — `ledger.append(record)`, `ledger.listByOrder(orderId)`, `ledger.verify()`. До подключения записи копятся в очереди. |
| `clock` | `now()` (Date), `nowMs()`, `advance(ms)`, `offsetMs()` — **используйте его вместо `new Date()`** для простоя 4 ч, автоакцепта 24–48 ч и сбоя > 4 ч. В демо админ двигает часы: `POST /api/dev/clock {advanceMinutes}` (событие `clock.advanced`). |
| `config` | `port, host, databaseUrl, demoMode, dataDir, downtimeNormMinutes (240), autoAcceptHours (24..48), fallbackOutageHours (4), raw (process.env)` — свои токены провайдеров читайте из `config.raw`. |
| `log` | `info/warn/error(msg, meta)` — маскирует ПДн (телефоны, e-mail, 10–20 цифр, госномера, поля name/phone/inn…). |

## Готовые маршруты ядра
`GET /api/health`, `GET /api/meta` (статусы, переходы, тарифы, кузова, регионы УрФО, нормативы), `GET /api/auth/demo-users`, `POST /api/auth/demo-login {userId|role}`, `POST /api/auth/otp/request {phone}` (в демо возвращает `devCode`), `POST /api/auth/otp/verify {phone, code}` → сессия или `{registered:false, phoneToken}` (для регистрации: `verifyPhoneToken(token, config)` из `src/core/app.mjs`), `POST /api/auth/logout`, `GET /api/auth/me`, `GET/POST /api/orders`, `GET /api/orders/:id` (+history, documents), `POST /api/orders/:id/transition {to, reason}`, `GET /api/notifications`, `GET/POST /api/dev/clock`, `GET /api/dev/events`.

`POST /api/orders` принимает camelCase или snake_case (`fromCity`, `toCity`, `freightRub` | `freight_kop`, `priceMinRub/priceMaxRub`, `tariff`, `driverUserId`, `carrierOrgId`, `vehicleId`, `bodyType`, `lengthM`, `metalType`, `weightT`, `distanceKm`, `draftStartedAt`, …) — см. `normalizeOrderInput` в `src/core/app.mjs`. Комиссия считается ядром по тарифу (`src/core/tariffs.mjs`: Старт 3%, Бизнес 1,5%, Корп 1%). Модуль pricing подключает расчёт вилки/маршрута через `orders.addHook('beforeCreate', ...)`.

## Демо-данные ядра (`src/core/demo.mjs`, `IDS`)
Заказчик `IDS.userCustomer` (орг. `orgCustomer`), перевозчики `IDS.userCarrierIp` (ИП, шаланда 13,6 м, коники, `vehicleIp`) и `IDS.userCarrierOoo` (ООО, тент-верх 12 м, `vehicleOoo`), админ `IDS.userAdmin`, наблюдатель `IDS.userObserver`, платформа `orgPlatform` (р/с ООО для комиссии). ИНН — с кодом региона «00» и верной контрольной суммой; р/с — с верным ключом для БИК `040000999` (`makeInn`, `makeAccount`, `accountKeyValid`).

## Тесты модуля
```js
import { startTestApp } from '../helpers/app.mjs';
const t = await startTestApp({ name: 'pricing', modules: ['pricing'] }); // своя БД reisk_test_pricing, эфемерный порт
const { token } = await t.login('customer');           // или t.login(IDS.userCarrierIp)
const r = await t.api('POST', '/api/orders', {...}, token); // { status, body, headers }
await t.close();
```

## UI-интеграция (кабинет ядра, `public/index.html`)
Кабинет ядра — SPA `/app/` (вход: `/app/#/login?next=<url>`, карточка рейса: `/app/#/orders/<id>`; главная `/` — режим «Показ») с входом (демо-пользователи / телефон+код) и навигацией по ролям. Страницы модулей (`public/<имя>/*.html`) открываются из навигации как есть; сессия общая (cookie `rk_session`, `fetch` с `credentials: 'same-origin'`).
- Общие стили: подключайте `/fonts.css` и `/ui/base.css` (токены: `--ink #0f1a2b`, `--signal #ff5a1f`, `--paper`, `--line`, `--f` Onest, `--mono` JetBrains Mono; классы `.btn .btn-primary .btn-ghost .card .chip .field`). Общая шапка для страниц модулей: `<script type="module" src="/ui/shell.js"></script>` + `<header data-rk-shell></header>` — нарисует бренд, пользователя, навигацию по роли и «Выйти».
- **Панель модуля в карточке рейса:** если есть файл `public/<имя>/order-panel.mjs` с `export async function mount(el, { order, user, api, refresh })`, кабинет смонтирует его в карточку рейса (порядок: pricing, driver, edo, payments, dlt). `api(method, path, body)` → JSON (бросает Error с `.status`), `refresh()` — перерисовать карточку. Пример: edo — карточка документов ЭТрН Т1–Т4/УПД с кнопками «Подписать» и «Скачать пакет 115-ФЗ (ZIP)»; payments — резерв/расщепление/статус; dlt — записи реестра и проверка цепочки.
- Пункты навигации по ролям задаёт `public/ui/nav.js` (интегратор); нужен свой пункт — в REQUESTS_TO_CORE.md.
