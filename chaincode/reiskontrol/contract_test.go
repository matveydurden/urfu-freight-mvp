package main

// Юнит-тесты chaincode на MockStub (fabric-chaincode-go/shimtest): `go test ./...` (нужна сеть для загрузки модулей,
// go.sum в репозитории). Чистая логика (формула, ПДн, контракт) — офлайн: `cd logic && go test ./...`. См. docs/FABRIC.md.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/hyperledger/fabric-chaincode-go/shimtest"
	"github.com/hyperledger/fabric-contract-api-go/contractapi"
	"github.com/urfu-freight-mvp/reiskontrol/logic"
)

const order = "3f2b8c1e-7a4d-4e9b-9c2a-1d5e6f7a8b9c"

type env struct {
	t     *testing.T
	stub  *shimtest.MockStub
	cc    *ReisKontrolContract
	ctx   *contractapi.TransactionContext
	txSeq int
}

func newEnv(t *testing.T) *env {
	cc := &ReisKontrolContract{}
	chaincode, err := contractapi.NewChaincode(cc)
	if err != nil {
		t.Fatal(err)
	}
	stub := shimtest.NewMockStub("reiskontrol", chaincode)
	ctx := &contractapi.TransactionContext{}
	ctx.SetStub(stub)
	return &env{t: t, stub: stub, cc: cc, ctx: ctx}
}

// tx оборачивает вызов в mock-транзакцию (свой txid и timestamp).
func (e *env) tx(fn func()) {
	e.txSeq++
	id := fmt.Sprintf("tx%06d", e.txSeq)
	e.stub.MockTransactionStart(id)
	fn()
	e.stub.MockTransactionEnd(id)
}

func (e *env) verify(orderID, presented, claimed string) (*logic.Result, error) {
	out, err := e.cc.VerifyAndAuthorize(e.ctx, orderID, presented, claimed)
	if err != nil {
		return nil, err
	}
	var r logic.Result
	if err := json.Unmarshal([]byte(out), &r); err != nil {
		return nil, err
	}
	return &r, nil
}

func key(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

func (e *env) record(t *testing.T, rec map[string]any) *RecordResult {
	rec["schema"] = "rk.dlt.v1"
	rec["order_id"] = order
	if rec["at"] == nil {
		rec["at"] = "2026-12-05T10:00:00.000Z"
	}
	b, _ := json.Marshal(rec)
	var out string
	var err error
	e.tx(func() { out, err = e.cc.RecordEvent(e.ctx, string(b), key(string(b))) })
	if err != nil {
		t.Fatalf("RecordEvent: %v", err)
	}
	var res RecordResult
	_ = json.Unmarshal([]byte(out), &res)
	return &res
}

var H = map[string]string{"etrn": strings.Repeat("1", 64), "upd": strings.Repeat("2", 64), "weight_photo": strings.Repeat("3", 64)}

func fill(t *testing.T, e *env) {
	e.record(t, map[string]any{"kind": "terms", "freight_kop": 5_000_000, "demurrage_rate_kop_per_hour": 100_000, "free_minutes": 240})
	e.record(t, map[string]any{"kind": "loading", "loaded_at": "2026-12-05T08:00:00Z"})
	for k, h := range H {
		e.record(t, map[string]any{"kind": "document", "doc_type": k, "doc_hash": h})
	}
	e.record(t, map[string]any{"kind": "demurrage", "demurrage_minutes": 300})
	e.record(t, map[string]any{"kind": "unloading", "unloaded_at": "2026-12-05T18:00:00Z"})
	e.record(t, map[string]any{"kind": "status", "status": "unloaded"})
}

func TestRecordEventIdempotent(t *testing.T) {
	e := newEnv(t)
	a := e.record(t, map[string]any{"kind": "status", "status": "loading"})
	b := e.record(t, map[string]any{"kind": "status", "status": "loading"})
	if a.Duplicate || !b.Duplicate || a.TxID != b.TxID {
		t.Fatalf("идемпотентность: %+v %+v", a, b)
	}
}

func TestRecordEventRejectsPII(t *testing.T) {
	e := newEnv(t)
	bad := `{"schema":"rk.dlt.v1","kind":"status","order_id":"ORD-1","at":"2026-12-05T10:00:00Z","status":"paid","driver_phone":"+79123456789"}`
	var err error
	e.tx(func() { _, err = e.cc.RecordEvent(e.ctx, bad, key(bad)) })
	if err == nil || strings.Contains(err.Error(), "79123456789") {
		t.Fatalf("ожидался отказ без значения ПДн в тексте, got %v", err)
	}
}

func TestVerifyAndAuthorizeEmitsPaymentAuthorizedOnce(t *testing.T) {
	e := newEnv(t)
	fill(t, e)
	presented, _ := json.Marshal(H)
	e.tx(func() {
		r, err := e.verify(order, string(presented), "5100000")
		if err != nil || !r.OK || r.AmountKop != 5_100_000 || r.Signal == nil {
			t.Fatalf("авторизация: %+v %v", r, err)
		}
	})
	if n := countEvents(e, "PaymentAuthorized"); n != 1 {
		t.Fatalf("PaymentAuthorized: %d событий", n)
	}
	e.tx(func() {
		r, err := e.verify(order, "{}", "-1")
		if err != nil || !r.OK || !r.Duplicate || r.Signal != nil {
			t.Fatalf("повтор: %+v %v", r, err)
		}
	})
	if n := countEvents(e, "PaymentAuthorized"); n != 0 {
		t.Fatalf("повтор не должен слать событие, получено %d", n)
	}
}

// countEvents вычитывает накопившиеся события MockStub (RecordAppended от fill тоже там).
func countEvents(e *env, name string) int {
	n := 0
	for {
		select {
		case ev := <-e.stub.ChaincodeEventsChannel:
			if ev.EventName == name {
				n++
			}
		default:
			return n
		}
	}
}

func TestVerifyAndAuthorizeRejectsHashMismatch(t *testing.T) {
	e := newEnv(t)
	fill(t, e)
	bad, _ := json.Marshal(map[string]string{"etrn": H["etrn"], "upd": strings.Repeat("f", 64), "weight_photo": H["weight_photo"]})
	e.tx(func() {
		r, err := e.verify(order, string(bad), "-1")
		if err != nil || r.OK || r.Reasons[0].Code != "HASH_MISMATCH" {
			t.Fatalf("ожидался HASH_MISMATCH: %+v %v", r, err)
		}
	})
	var hist []Envelope
	e.tx(func() {
		out, _ := e.cc.GetHistory(e.ctx, order)
		_ = json.Unmarshal([]byte(out), &hist)
	})
	if last := hist[len(hist)-1].Record; last.Kind != "rejection" || last.ReasonCodes[0] != "HASH_MISMATCH" {
		t.Fatalf("отказ не записан: %+v", last)
	}
}

func TestGetRecordsByDocHash(t *testing.T) {
	e := newEnv(t)
	fill(t, e)
	var out []Envelope
	e.tx(func() {
		s, _ := e.cc.GetRecordsByDocHash(e.ctx, strings.ToUpper(H["upd"]))
		_ = json.Unmarshal([]byte(s), &out)
	})
	if len(out) != 1 || out[0].Record.DocType != "upd" {
		t.Fatalf("поиск по хэшу: %+v", out)
	}
}
