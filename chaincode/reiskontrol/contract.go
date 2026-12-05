package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/hyperledger/fabric-contract-api-go/contractapi"
	"github.com/urfu-freight-mvp/reiskontrol/logic"
)

// Ключи world state (все — composite keys, без ПДн):
//
//	rec~order_id~ts~txid  → Envelope (запись + метаданные транзакции)
//	idem~key              → txid (идемпотентность RecordEvent)
//	doc~sha256~order~txid → 0x00 (индекс для проверки документа по хэшу)
//	auth~order_id         → txid (рейс уже авторизован — защита от двойной выплаты)
const (
	prefixRecord = "rec"
	prefixIdem   = "idem"
	prefixDoc    = "doc"
	prefixAuth   = "auth"
)

// ReisKontrolContract — смарт-контракт: RecordEvent, VerifyAndAuthorize, GetHistory (+ GetOrderState, GetRecordsByDocHash).
type ReisKontrolContract struct {
	contractapi.Contract
}

// Envelope — то, что лежит в world state по каждой записи.
type Envelope struct {
	TxID      string       `json:"tx_id"`
	Timestamp string       `json:"timestamp"`
	Creator   string       `json:"creator_msp"`
	Record    logic.Record `json:"record"`
}

// RecordResult — ответ RecordEvent.
type RecordResult struct {
	TxID      string `json:"tx_id"`
	Duplicate bool   `json:"duplicate"`
}

func txTime(ctx contractapi.TransactionContextInterface) (string, error) {
	ts, err := ctx.GetStub().GetTxTimestamp()
	if err != nil {
		return "", err
	}
	// Детерминированно на всех endorsing peer: берём время транзакции, а не time.Now().
	return ts.AsTime().UTC().Format("2006-01-02T15:04:05.000Z"), nil
}

func creatorMSP(ctx contractapi.TransactionContextInterface) string {
	ci := ctx.GetClientIdentity()
	if ci == nil {
		return ""
	}
	id, err := ci.GetMSPID()
	if err != nil {
		return ""
	}
	return id
}

// writerMSPs — организации, которым разрешено писать (RecordEvent / VerifyAndAuthorize).
// Наблюдатели (банк, страховая) только читают и эндорсят. Переопределяется env chaincode RK_WRITER_MSPS="PlatformMSP,…".
func writerMSPs() []string {
	if v := os.Getenv("RK_WRITER_MSPS"); v != "" {
		return strings.Split(v, ",")
	}
	return []string{"PlatformMSP"}
}

func assertWriter(ctx contractapi.TransactionContextInterface) error {
	if ctx.GetClientIdentity() == nil { // MockStub в юнит-тестах — без идентичности клиента
		return nil
	}
	msp := creatorMSP(ctx)
	for _, w := range writerMSPs() {
		if strings.TrimSpace(w) == msp {
			return nil
		}
	}
	return fmt.Errorf("организация %q не может писать в реестр (только чтение)", msp)
}

// put — запись без проверки идемпотентности (внутренняя).
func (c *ReisKontrolContract) put(ctx contractapi.TransactionContextInterface, r *logic.Record) (string, error) {
	stub := ctx.GetStub()
	txID := stub.GetTxID()
	ts, err := txTime(ctx)
	if err != nil {
		return "", err
	}
	env := Envelope{TxID: txID, Timestamp: ts, Creator: creatorMSP(ctx), Record: *r}
	b, err := json.Marshal(env)
	if err != nil {
		return "", err
	}
	tsKey, _ := stub.GetTxTimestamp()
	key, err := stub.CreateCompositeKey(prefixRecord, []string{r.OrderID, fmt.Sprintf("%020d", tsKey.AsTime().UnixNano()), txID})
	if err != nil {
		return "", err
	}
	if err := stub.PutState(key, b); err != nil {
		return "", err
	}
	if r.DocHash != "" {
		dk, err := stub.CreateCompositeKey(prefixDoc, []string{r.DocHash, r.OrderID, txID})
		if err != nil {
			return "", err
		}
		if err := stub.PutState(dk, []byte{0}); err != nil {
			return "", err
		}
	}
	return txID, nil
}

// RecordEvent записывает событие рейса. recordJSON — запись rk.dlt.v1 (валидация allowlist + запрет ПДн
// повторяется здесь, на peer: клиенту не доверяем). idempotencyKey — SHA-256 hex от клиента.
//
// Все транзакции возвращают JSON-строку: contractapi не умеет описывать в метаданных указатели на скаляры
// (*int64 в Record), а клиент (FabricLedger) всё равно разбирает JSON.
func (c *ReisKontrolContract) RecordEvent(ctx contractapi.TransactionContextInterface, recordJSON string, idempotencyKey string) (string, error) {
	if err := assertWriter(ctx); err != nil {
		return "", err
	}
	rec, errs := logic.ValidateRecordJSON([]byte(recordJSON))
	if len(errs) > 0 {
		parts := make([]string, 0, len(errs))
		for _, e := range errs {
			parts = append(parts, e.String())
		}
		return "", fmt.Errorf("запись отклонена: %s", strings.Join(parts, ", "))
	}
	if rec.Kind == "authorization" || rec.Kind == "rejection" {
		return "", fmt.Errorf("записи %s создаёт только VerifyAndAuthorize", rec.Kind)
	}
	stub := ctx.GetStub()
	if len(idempotencyKey) != 64 {
		return "", fmt.Errorf("idempotencyKey: ожидается SHA-256 hex")
	}
	ik, err := stub.CreateCompositeKey(prefixIdem, []string{idempotencyKey})
	if err != nil {
		return "", err
	}
	if prev, err := stub.GetState(ik); err != nil {
		return "", err
	} else if prev != nil {
		return toJSON(RecordResult{TxID: string(prev), Duplicate: true})
	}
	txID, err := c.put(ctx, rec)
	if err != nil {
		return "", err
	}
	if err := stub.PutState(ik, []byte(txID)); err != nil {
		return "", err
	}
	ev, _ := json.Marshal(map[string]string{"order_id": rec.OrderID, "kind": rec.Kind, "tx_id": txID})
	_ = stub.SetEvent("RecordAppended", ev)
	return toJSON(RecordResult{TxID: txID})
}

func toJSON(v any) (string, error) {
	b, err := json.Marshal(v)
	return string(b), err
}

func (c *ReisKontrolContract) load(ctx contractapi.TransactionContextInterface, orderID string) ([]Envelope, error) {
	it, err := ctx.GetStub().GetStateByPartialCompositeKey(prefixRecord, []string{orderID})
	if err != nil {
		return nil, err
	}
	defer it.Close()
	var out []Envelope
	for it.HasNext() {
		kv, err := it.Next()
		if err != nil {
			return nil, err
		}
		var e Envelope
		if err := json.Unmarshal(kv.Value, &e); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, nil // ключи упорядочены по ts~txid → хронология
}

// GetHistory — все записи рейса в хронологическом порядке (read-only, для наблюдателя).
func (c *ReisKontrolContract) GetHistory(ctx contractapi.TransactionContextInterface, orderID string) (string, error) {
	envs, err := c.load(ctx, orderID)
	if err != nil {
		return "", err
	}
	if envs == nil {
		envs = []Envelope{}
	}
	return toJSON(envs)
}

// GetOrderState — свёртка записей рейса.
func (c *ReisKontrolContract) GetOrderState(ctx contractapi.TransactionContextInterface, orderID string) (string, error) {
	s, err := c.state(ctx, orderID)
	if err != nil {
		return "", err
	}
	return toJSON(s)
}

func (c *ReisKontrolContract) state(ctx contractapi.TransactionContextInterface, orderID string) (*logic.OrderState, error) {
	envs, err := c.load(ctx, orderID)
	if err != nil {
		return nil, err
	}
	recs := make([]logic.Record, 0, len(envs))
	for _, e := range envs {
		recs = append(recs, e.Record)
	}
	s := logic.FoldOrderState(recs)
	return &s, nil
}

// GetRecordsByDocHash — проверка документа по SHA-256 любым участником канала.
func (c *ReisKontrolContract) GetRecordsByDocHash(ctx contractapi.TransactionContextInterface, sha256 string) (string, error) {
	stub := ctx.GetStub()
	it, err := stub.GetStateByPartialCompositeKey(prefixDoc, []string{strings.ToLower(sha256)})
	if err != nil {
		return "", err
	}
	defer it.Close()
	out := []Envelope{}
	for it.HasNext() {
		kv, err := it.Next()
		if err != nil {
			return "", err
		}
		_, parts, err := stub.SplitCompositeKey(kv.Key)
		if err != nil || len(parts) != 3 {
			continue
		}
		envs, err := c.load(ctx, parts[1])
		if err != nil {
			return "", err
		}
		for _, e := range envs {
			if e.TxID == parts[2] && e.Record.DocHash == parts[0] {
				out = append(out, e)
			}
		}
	}
	return toJSON(out)
}

// VerifyAndAuthorize — смарт-контракт: хэши документов, формула «фрахт + простой − штраф», статус.
// presentedJSON — {"etrn": "...", "upd": "...", "weight_photo": "..."} или "{}" (режим «только наличие»).
// claimedAmountKop — сумма платёжного модуля в копейках или "-1" (не сверять).
// Успех → запись authorization + событие PaymentAuthorized (его слушает FabricLedger и платёжный шлюз банка).
// Отказ → запись rejection с кодами причин (транзакция фиксируется, чтобы отказ был виден наблюдателю).
func (c *ReisKontrolContract) VerifyAndAuthorize(ctx contractapi.TransactionContextInterface, orderID string, presentedJSON string, claimedAmountKop string) (string, error) {
	if err := assertWriter(ctx); err != nil {
		return "", err
	}
	res, err := c.verify(ctx, orderID, presentedJSON, claimedAmountKop)
	if err != nil {
		return "", err
	}
	return toJSON(res)
}

func (c *ReisKontrolContract) verify(ctx contractapi.TransactionContextInterface, orderID string, presentedJSON string, claimedAmountKop string) (*logic.Result, error) {
	state, err := c.state(ctx, orderID)
	if err != nil {
		return nil, err
	}
	now, err := txTime(ctx)
	if err != nil {
		return nil, err
	}
	var presented map[string]string
	if presentedJSON != "" && presentedJSON != "{}" && presentedJSON != "null" {
		if err := json.Unmarshal([]byte(presentedJSON), &presented); err != nil {
			return nil, fmt.Errorf("presentedJSON: %v", err)
		}
	}
	var claimed *int64
	if v, err := strconv.ParseInt(claimedAmountKop, 10, 64); err == nil && v >= 0 {
		claimed = &v
	}
	res := logic.VerifyAndAuthorize(logic.VerifyInput{OrderID: orderID, State: state, Presented: presented, ClaimedAmountKop: claimed}, now)
	if res.OK && res.Duplicate {
		return &res, nil
	}
	if state.OrderID == "" {
		return &res, nil
	}
	stub := ctx.GetStub()
	if res.OK {
		ak, _ := stub.CreateCompositeKey(prefixAuth, []string{orderID})
		if prev, _ := stub.GetState(ak); prev != nil {
			res.Duplicate, res.Signal = true, nil
			return &res, nil
		}
		b := res.Breakdown
		amount, f, d, p, m := res.AmountKop, b.FreightKop, b.DemurrageKop, b.PenaltyKop, b.BillableMinutes
		rec := &logic.Record{
			Schema: logic.SchemaVersion, Kind: "authorization", OrderID: orderID, At: now, SourceEvent: "contract",
			AmountKop: &amount, FreightKop: &f, DemurrageKop: &d, PenaltyKop: &p, BillableMinutes: &m, ContractVersion: logic.ContractVersion,
		}
		txID, err := c.put(ctx, rec)
		if err != nil {
			return nil, err
		}
		if err := stub.PutState(ak, []byte(txID)); err != nil {
			return nil, err
		}
		sig, _ := json.Marshal(res.Signal)
		if err := stub.SetEvent("PaymentAuthorized", sig); err != nil {
			return nil, err
		}
		return &res, nil
	}
	codes := make([]string, 0, len(res.Reasons))
	seen := map[string]bool{}
	for _, r := range res.Reasons {
		if !seen[r.Code] {
			seen[r.Code] = true
			codes = append(codes, r.Code)
		}
	}
	rec := &logic.Record{Schema: logic.SchemaVersion, Kind: "rejection", OrderID: orderID, At: now, SourceEvent: "contract", ReasonCodes: codes, ContractVersion: logic.ContractVersion}
	if _, err := c.put(ctx, rec); err != nil {
		return nil, err
	}
	return &res, nil
}
