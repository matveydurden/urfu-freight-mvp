# Безопасность MVP v1

## Размещение и TLS
- Серверы, БД, S3 и бэкапы — в РФ (Yandex Cloud / Selectel), ПДн по 152-ФЗ не покидают РФ.
- Снаружи только 443. TLS 1.3 терминируется на nginx; приложение слушает 127.0.0.1:3106. Если reverse-proxy нет, приложение само поднимает HTTPS (`TLS_CERT`, `TLS_KEY` в env, `minVersion: 'TLSv1.3'`, см. `src/core/app.mjs`).
- HTTPS обязателен: без него браузер не включит Service Worker и геолокацию на телефоне водителя (secure context).

```nginx
server {
  listen 443 ssl http2;
  server_name reisk.example.ru;
  ssl_certificate     /etc/letsencrypt/live/reisk.example.ru/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/reisk.example.ru/privkey.pem;
  ssl_protocols TLSv1.3;
  ssl_prefer_server_ciphers off;
  ssl_session_tickets off;
  ssl_stapling on; ssl_stapling_verify on;
  add_header Strict-Transport-Security "max-age=63072000; includeSubDomains" always;
  add_header X-Content-Type-Options nosniff always;
  add_header Referrer-Policy same-origin always;
  add_header Permissions-Policy "geolocation=(self), camera=(self)" always;
  client_max_body_size 25m;
  location / {
    proxy_pass http://127.0.0.1:3106;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;   # приложение доверяет ему только при TRUST_PROXY=1
    proxy_set_header X-Forwarded-Proto https;
  }
}
server { listen 80; server_name reisk.example.ru; return 301 https://$host$request_uri; }
```
Для ГОСТ-TLS (если потребует банк или ЭПД-оператор) нужен отдельный КриптоПро-шлюз перед сервисом интеграций. Публичный фронт остаётся на TLS 1.3.

## Аутентификация и RBAC
- Сессии хранятся в таблице `sessions` только как SHA-256 токена. Cookie `rk_session` с флагами HttpOnly и SameSite=Lax, Secure при HTTPS. Для API доступен Bearer. TTL задаёт `SESSION_TTL_HOURS`.
- Вход по телефону: одноразовый код хранится в `otp_codes` хэшем, живёт 10 минут, допускается до 5 попыток. Демо-вход работает только при `DEMO_MODE=1`, в бою `DEMO_MODE=0`.
- Роль и организация берутся только из серверной сессии; заголовки клиента (`X-Role` из демо-версии) больше не используются.
- Проверки прав:
  - на маршруте: `roles` в `router.add`;
  - матрица действий: `auth.assertCan`;
  - доступ к объекту: `auth.assertOrderAccess`. Заказчик видит заявки только своей организации, перевозчик — только свои рейсы, наблюдатель — только обезличенный реестр.
- Тесты RBAC: `tests/core/core.test.mjs` и тесты модулей.

## Деньги и idempotency
- Суммы хранятся целыми копейками (bigint), без float.
- Каждый платёж (резерв, дорезерв, выплата перевозчику, комиссия, возврат) идёт с уникальным `idempotency_key` (UNIQUE в БД). Повтор с тем же ключом возвращает прежний результат без второго списания; тот же ключ с другим телом даёт 409. Тест: `tests/payments/`.
- Выплаты разрешены только на р/с юрлица/ИП (40702/40802) с проверкой контрольного ключа по БИК. Карты и счета физлиц (40817/40820) запрещены.

## ПДн (152-ФЗ)
- В каталог перевозчик попадает только после opt-in согласия. Согласие хранится с версией и хэшем текста.
- В реестр DLT попадают только обезличенные поля: order_id, SHA-256 документов, время, минуты простоя, суммы, статус. ПДн отсекаются белым списком полей и проверкой значений; тест подтверждает, что ни одно сидовое ФИО, ИНН, телефон или госномер в реестр не попадает.
- Логи без ПДн: `src/core/log.mjs` маскирует телефоны, e-mail, длинные номера, госномера и поля name/phone/inn. В аудит (`audit_log`) пишутся только id и коды действий.

## Секреты
- Все секреты хранятся только в окружении: `.env` в `.gitignore`, пример с заглушками — `.env.example`. В коде и репозитории токенов нет.
- В бою секреты лежат в Lockbox (Yandex) или Vault. Ключи УКЭП хранятся в HSM/облачной подписи провайдера, а не в БД.
- Приложение подключается к БД ролью `reisk_app` без superuser.

## Бэкапы
- `scripts/backup.sh` делает ежедневно `pg_dump -Fc`, архив S3-хранилища и реплики реестра, считает SHA256SUMS и удаляет копии старше 14 дней. Копия отправляется в S3 в РФ (`BACKUP_S3_URI`). Для cron: `15 3 * * *`.
- `scripts/restore.sh <каталог>` сверяет контрольные суммы, затем выполняет `pg_restore --clean` и распаковку хранилища. Восстановление проверяется раз в месяц на стенде.
