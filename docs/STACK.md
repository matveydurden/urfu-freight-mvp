# Стек MVP v1 и путь к целевому стеку ТЗ

## Что в ТЗ (п.4)
Backend — Python (FastAPI) или Go + PostgreSQL 16 (PostGIS) + Redis + S3 в РФ; фронтенд и PWA водителя — Next.js (React + TypeScript + Tailwind); DLT — Hyperledger Fabric 2.5 (Docker, 2–3 peer).

## Что выбрано в v1 и почему
| Слой | ТЗ | v1 | Почему так |
|---|---|---|---|
| Backend | FastAPI / Go | **Node.js 22**, `node:http` без фреймворка, один пакет `pg` | Демо-версия уже на Node без зависимостей: команда показывает её сейчас, переписывание на другой язык съело бы спринт без пользы для критериев приёмки. Интерфейсы сделаны так, чтобы переписать слой за слоем (см. ниже). |
| БД | PostgreSQL 16 + PostGIS | **PostgreSQL 16.15** (локальный кластер 127.0.0.1:5544, БД `reisk_mvp`, роль `reisk_app` без superuser) | Таблицы ТЗ: organizations, users, vehicles, price_corridors, orders, order_documents, telemetry_events + payments (idempotency_key UNIQUE), ledger и служебные. Миграции — чистый SQL (`db/migrations/NNN_*.sql`), переносятся в Alembic/goose без изменений. |
| Геозоны | PostGIS | **haversine в JS** (`src/modules/driver/lib/geo.mjs`) | PostGIS в локальном кластере не установлен (есть только cube/earthdistance). Геозона — круг радиусом `orders.geofence_radius_m` (500 м) вокруг точки погрузки/выгрузки; на 50–100 машин расчёт в приложении дешевле. В целевом стеке — `geography(Point)` + `ST_DWithin`, интерфейс `isInside(point, zone)` не меняется. |
| Очереди/кэш | Redis | **нет** (планировщик — `setInterval` в процессе) | На пилоте 400 рейсов/мес хватает одного процесса. Автоакцепт и проверка SLA идемпотентны (повторный запуск ничего не дублирует), поэтому переход на Redis/cron-воркер прямой. |
| Хранилище | S3 в РФ | **S3-совместимый интерфейс**: локальный драйвер (`data/s3`) + адаптер S3 SigV4 (MinIO / Yandex Object Storage / Selectel) | `STORAGE_DRIVER=s3` + ключи в env. |
| Фронтенд | Next.js + TS + Tailwind | **ванильный JS (ES-модули) без сборки**, общая дизайн-система `public/ui/base.css` | Без сборки: демо открывается мгновенно, нет toolchain. Компоненты разбиты по страницам модулей; перенос в Next.js — 1:1 по страницам, API уже JSON. |
| PWA водителя | Next.js PWA | **manifest + Service Worker + IndexedDB** (`public/driver/`) | Офлайн-очередь работает и без SW (IndexedDB + событие `online`), SW кэширует оболочку. |
| Уведомления | Telegram-бот | **адаптер**: мок по умолчанию, реальный Bot API при `TELEGRAM_BOT_TOKEN` | |
| DLT | Hyperledger Fabric 2.5 | **LedgerAdapter**: локальная append-only хэш-цепочка с подписью платформы и узлом наблюдателя; каркас chaincode на Go (`chaincode/`) | Docker на стенде нет, сеть Fabric не поднять. Смарт-контракт — чистая функция с общими тест-векторами для JS и Go. |
| Авторизация | — | сессии в БД (SHA-256 токена), cookie HttpOnly / Bearer; вход по телефону + код (мок) и демо-вход | Роль и организация берутся только из серверной сессии. |

## Как перейти на целевой стек
1. **Схема БД остаётся.** SQL-миграции переносятся в Alembic (FastAPI) или goose/atlas (Go) как есть.
2. **API остаётся.** REST-маршруты и JSON-формы описаны в `docs/CORE_API.md` и `docs/<модуль>.md`. Новый backend реализует те же маршруты, и фронтенд не меняется.
3. **Чистые функции без I/O переносятся 1:1 и проверяются теми же тест-векторами:**
   - автомат статусов `src/core/status.mjs`;
   - тарифы и комиссии `src/core/tariffs.mjs`;
   - вилка цены (модуль pricing);
   - простой (модуль driver);
   - расчёт выплаты и смарт-контракт (модули payments и dlt).
4. **Адаптеры внешних сервисов уже за интерфейсами:** KYC, маршрут, ЭПД, подпись, банк, хранилище, Telegram, реестр. Реальные реализации включаются переменными окружения, список — в `docs/EXTERNAL.md`.
5. **Frontend:** страницы `public/<модуль>/` переносятся в маршруты Next.js `app/<модуль>/`. Дизайн-токены из `public/ui/base.css` переносятся в `tailwind.config` (colors.ink, colors.signal, fontFamily).

## Запуск
```bash
cp .env.example .env    # DATABASE_URL, SESSION_SECRET
npm install             # единственная зависимость — pg
npm run migrate         # или автоматически при старте
npm start               # http://0.0.0.0:3106
npm test                # юнит + интеграционные (отдельные тестовые БД reisk_test_*)
npm run acceptance      # сквозной сценарий по 5 критериям приёмки, отчёт PASS/FAIL
```
