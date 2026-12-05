# Hyperledger Fabric 2.5 для «РейсКонтроль»: развёртывание и переключение LedgerAdapter

В MVP реестр работает через `LocalLedger` (два узла в одном процессе, см. `docs/dlt.md`). Для боя — сеть Fabric 2.5 из 2–3 peer-узлов разных организаций и chaincode `chaincode/reiskontrol`. Ниже — целевая схема и пошаговый запуск. В текущей среде (нет docker) не разворачивалось; chaincode собран и протестирован на MockStub (`go test`).

## 1. Топология

```
               ┌──────────── канал reiskontrol ─────────────┐
 Платформа (PlatformMSP)      Банк (BankMSP)          Страховая (InsurerMSP, опц.)
  peer0.platform  ◄─gossip─►  peer0.bank   ◄─gossip─►  peer0.insurer
  (endorser + клиент API)     (endorser, read-only)    (endorser, read-only)
          │
  orderer: Raft, 3 узла (orderer0..2.platform; в пилоте допустим 1 узел)
```

| Организация | MSP | Узлы | Роль в реестре |
|---|---|---|---|
| ООО «РейсКонтроль» | `PlatformMSP` | `peer0.platform` (+ `peer1` для отказоустойчивости), orderer-узлы Raft | пишет записи (RecordEvent), вызывает контракт (VerifyAndAuthorize) |
| Банк номинального счёта | `BankMSP` | `peer0.bank` | хранит полную копию реестра, **эндорсит** каждую транзакцию (аналог `endorsement` наблюдателя в LocalLedger), читает, слушает `PaymentAuthorized` |
| Страховая (опц.) | `InsurerMSP` | `peer0.insurer` | хранит копию, читает |

Почему так: подмена у одной стороны невозможна — транзакция валидна, только если её результат совпал у peer платформы и peer банка (endorsement policy), а блоки упорядочены и связаны хэшами orderer'ом. ПДн в реестре нет вообще (валидатор в API и повторно в chaincode), поэтому private data collections не нужны — канал целиком доступен участникам.

## 2. Каналы и политики

- Один прикладной канал `reiskontrol` (с 2.3 без системного канала: создаётся через `osnadmin channel join`).
- **Endorsement policy chaincode**: `AND('PlatformMSP.peer','BankMSP.peer')` — каждую запись подписывают и платформа, и банк. С тремя организациями: `OutOf(2, 'PlatformMSP.peer','BankMSP.peer','InsurerMSP.peer')` с обязательной платформой — `AND('PlatformMSP.peer', OR('BankMSP.peer','InsurerMSP.peer'))`.
- **Право записи** — дополнительно в самом chaincode: `RecordEvent` и `VerifyAndAuthorize` принимаются только от клиентов MSP из `RK_WRITER_MSPS` (по умолчанию `PlatformMSP`); банк и страховая — только чтение (`GetHistory`, `GetOrderState`, `GetRecordsByDocHash`) и эндорсмент.
- **Lifecycle**: `LifecycleEndorsement` и `Endorsement` канала — `MAJORITY Endorsement` (установка/обновление chaincode требует согласия большинства организаций).
- **ACL канала**: `qscc/GetBlockByNumber`, `cscc` — `/Channel/Application/Readers` (все члены канала могут выгружать блоки для аудита).
- **Admins** канала — `MAJORITY Admins`: добавление новой организации (второй банк факторинга по ТЗ V2) — через обновление конфигурации канала с подписями большинства.

Фрагмент `configtx.yaml` (профиль канала):

```yaml
Organizations:
  - &PlatformOrg
    Name: PlatformMSP
    ID: PlatformMSP
    MSPDir: crypto/peerOrganizations/platform.reiskontrol.local/msp
    Policies:
      Readers: { Type: Signature, Rule: "OR('PlatformMSP.member')" }
      Writers: { Type: Signature, Rule: "OR('PlatformMSP.member')" }
      Admins:  { Type: Signature, Rule: "OR('PlatformMSP.admin')" }
      Endorsement: { Type: Signature, Rule: "OR('PlatformMSP.peer')" }
    AnchorPeers: [{ Host: peer0.platform.reiskontrol.local, Port: 7051 }]
  - &BankOrg
    Name: BankMSP
    ID: BankMSP
    MSPDir: crypto/peerOrganizations/bank.reiskontrol.local/msp
    Policies:
      Readers: { Type: Signature, Rule: "OR('BankMSP.member')" }
      Writers: { Type: Signature, Rule: "OR('BankMSP.member')" }
      Admins:  { Type: Signature, Rule: "OR('BankMSP.admin')" }
      Endorsement: { Type: Signature, Rule: "OR('BankMSP.peer')" }
    AnchorPeers: [{ Host: peer0.bank.reiskontrol.local, Port: 9051 }]

Profiles:
  ReisKontrolChannel:
    <<: *ChannelDefaults
    Orderer:
      <<: *OrdererDefaults
      OrdererType: etcdraft
      Organizations: [*OrdererOrg]
    Application:
      <<: *ApplicationDefaults
      Organizations: [*PlatformOrg, *BankOrg]
      Capabilities: { V2_5: true }
      Policies:
        Readers: { Type: ImplicitMeta, Rule: "ANY Readers" }
        Writers: { Type: ImplicitMeta, Rule: "ANY Writers" }
        Admins:  { Type: ImplicitMeta, Rule: "MAJORITY Admins" }
        LifecycleEndorsement: { Type: ImplicitMeta, Rule: "MAJORITY Endorsement" }
        Endorsement: { Type: ImplicitMeta, Rule: "MAJORITY Endorsement" }
```

## 3. Развёртывание (docker, серверы в РФ)

Требования: Docker 24+, docker compose, бинарники Fabric 2.5 (`peer`, `osnadmin`, `configtxgen`, `fabric-ca-client`), Go 1.22. Самый короткий путь для пилота — `fabric-samples/test-network` с заменой организаций.

```bash
# 0) бинарники и образы Fabric 2.5 / CA 1.5
curl -sSLO https://raw.githubusercontent.com/hyperledger/fabric/main/scripts/install-fabric.sh
bash install-fabric.sh --fabric-version 2.5.10 --ca-version 1.5.13 docker binary

# 1) удостоверения: Fabric CA на каждую организацию (в пилоте можно cryptogen)
#    PlatformMSP: peer0, admin, клиент приложения "rk-app"; BankMSP: peer0, admin, клиент "bank-observer"
#    TLS включён везде (TLS 1.3 на nginx перед API, gRPC peer — mTLS)

# 2) orderer + peers
docker compose -f deploy/fabric/compose.yaml up -d      # orderer0..2, peer0.platform, peer0.bank, couchdb не нужен (LevelDB)

# 3) канал
configtxgen -profile ReisKontrolChannel -outputBlock reiskontrol.block -channelID reiskontrol
for o in orderer0 orderer1 orderer2; do
  osnadmin channel join --channelID reiskontrol --config-block reiskontrol.block -o $o:7053 --ca-file … --client-cert … --client-key …
done
peer channel join -b reiskontrol.block          # от имени admin PlatformMSP, затем admin BankMSP на peer0.bank
peer channel update …anchors…                   # anchor peers обеих организаций

# 4) chaincode (обычный lifecycle; вариант CCaaS — см. ниже)
cd chaincode/reiskontrol && go mod tidy && go test ./... && cd -
peer lifecycle chaincode package reiskontrol.tar.gz --path chaincode/reiskontrol --lang golang --label reiskontrol_1.0
peer lifecycle chaincode install reiskontrol.tar.gz                    # на peer0.platform и peer0.bank
peer lifecycle chaincode approveformyorg -C reiskontrol -n reiskontrol -v 1.0 --sequence 1 \
  --package-id <ID> --signature-policy "AND('PlatformMSP.peer','BankMSP.peer')"   # admin каждой орг.
peer lifecycle chaincode commit -C reiskontrol -n reiskontrol -v 1.0 --sequence 1 \
  --signature-policy "AND('PlatformMSP.peer','BankMSP.peer')" --peerAddresses peer0.platform:7051 --peerAddresses peer0.bank:9051 …

# 5) проверка
peer chaincode invoke -C reiskontrol -n reiskontrol -c '{"function":"RecordEvent","Args":["{\"schema\":\"rk.dlt.v1\",\"kind\":\"status\",\"order_id\":\"ORD-TEST-1\",\"at\":\"2026-12-05T10:00:00Z\",\"status\":\"created\"}","<sha256 hex>"]}' …
peer chaincode query  -C reiskontrol -n reiskontrol -c '{"function":"GetHistory","Args":["ORD-TEST-1"]}'
# запись с ПДн должна быть отклонена chaincode:
peer chaincode invoke … '{"function":"RecordEvent","Args":["{…,\"driver_phone\":\"+79…\"}","…"]}'   # → «запись отклонена: driver_phone:FIELD_NOT_ALLOWED…»
```

**Chaincode-as-a-Service** (удобно в docker/k8s): `main.go` при заданном `CHAINCODE_SERVER_ADDRESS` сам поднимает gRPC-сервер; пакет — `connection.json` с адресом контейнера, `CHAINCODE_ID` = package ID после install.

**Мониторинг и бэкап**: метрики peer/orderer (Prometheus `operations.listenAddress`), снимки ledger (`peer snapshot submitrequest`) — ежедневно, вместе с бэкапом PostgreSQL.

## 4. Chaincode `reiskontrol`

| Функция | Тип | Что делает |
|---|---|---|
| `RecordEvent(recordJSON, idempotencyKey)` | submit, только `RK_WRITER_MSPS` | валидирует запись `rk.dlt.v1` (allowlist + запрет ПДн, Go-порт валидатора), идемпотентно пишет `rec~order~ts~tx`, индекс `doc~sha256~order~tx`, событие `RecordAppended`. Записи `authorization`/`rejection` вручную не принимаются |
| `VerifyAndAuthorize(orderID, presentedJSON, claimedAmountKop)` | submit (или evaluate для холостой проверки) | свёртка истории рейса → контракт (`logic.VerifyAndAuthorize`, формула и проверки как в JS) → запись `authorization` + **событие `PaymentAuthorized`** (один раз на рейс, ключ `auth~order`) или запись `rejection` с кодами причин |
| `GetHistory(orderID)` | evaluate | записи рейса в хронологии (envelope: tx_id, время транзакции, MSP автора, запись) |
| `GetOrderState(orderID)` | evaluate | свёрнутое состояние рейса |
| `GetRecordsByDocHash(sha256)` | evaluate | проверка документа по хэшу |

Время в записях блока — `GetTxTimestamp()` (детерминированно на всех endorser'ах), не `time.Now()`. Все функции возвращают JSON-строку.

### Тесты chaincode
- `cd chaincode/reiskontrol/logic && go test ./...` — чистая логика без зависимостей Fabric, офлайн: формула по общим тест-векторам `testdata/formula_vectors.json` (те же, что `tests/dlt/contract.test.mjs`), отказы контракта, ПДн, нормализация.
- `cd chaincode/reiskontrol && go test ./...` — chaincode на `shimtest.MockStub`: идемпотентность RecordEvent, отказ на ПДн без утечки значения в ошибку, один `PaymentAuthorized` на рейс, отказ на подменённый хэш с записью `rejection`, поиск по хэшу. Нужна сеть для загрузки модулей (go.sum в репозитории). Прогнано, зелёное.

## 5. Переключение LedgerAdapter на Fabric

1. Установить клиент: `npm i @hyperledger/fabric-gateway @grpc/grpc-js` (запрос интегратору — `package.json` общий).
2. Выпустить удостоверение клиента приложения в `PlatformMSP` (Fabric CA, роль client), положить сертификат/ключ и TLS CA peer'а на сервер приложения (секрет-хранилище, не в git).
3. Задать окружение:

```env
DLT_LEDGER=fabric
FABRIC_PEER_ENDPOINT=peer0.platform.reiskontrol.local:7051
FABRIC_PEER_HOST_ALIAS=peer0.platform.reiskontrol.local
FABRIC_TLS_CERT_PATH=/etc/reisk/fabric/peer0-platform-tls-ca.pem
FABRIC_MSP_ID=PlatformMSP
FABRIC_CERT_PATH=/etc/reisk/fabric/rk-app/cert.pem
FABRIC_KEY_PATH=/etc/reisk/fabric/rk-app/keystore/        # файл или каталог keystore
FABRIC_CHANNEL=reiskontrol
FABRIC_CHAINCODE=reiskontrol
```

4. Перезапустить сервер. `src/modules/dlt/adapters/ledger.mjs` создаст `FabricLedger` вместо `LocalLedger`; подписчик событий, API и UI не меняются. Валидация «без ПДн» выполняется дважды: в Node до отправки и в chaincode на peer.
5. `PaymentAuthorized` приходит событием chaincode → `FabricLedger` пробрасывает его в шину как `payment.authorized` (тот же payload + `ledger: 'fabric'`). Банк может слушать то же событие напрямую со своего peer — это и есть «сигнал в платёжный сервис банка» из ТЗ.
6. Перенос истории из LocalLedger: прогнать записи `dlt_blocks` (node_id='platform', по возрастанию idx, кроме `authorization`/`rejection`) через `RecordEvent` с теми же `idempotency_key` — повтор безопасен; затем для выгруженных и неоплаченных рейсов вызвать `VerifyAndAuthorize`.

Ограничения `FabricLedger` в MVP-UI: поблочная лента (`/api/dlt/blocks`) пуста — история показывается по рейсам (`GetHistory`); целостность реплик обеспечивает протокол Fabric (endorsement + ordering + валидация на каждом peer), отдельная сверка не нужна. Поблочный просмотр — через `qscc GetBlockByNumber` (доработка).
