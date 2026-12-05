package logic

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

type vector struct {
	Name  string `json:"name"`
	Terms struct {
		FreightKop              json.Number `json:"freight_kop"`
		DemurrageRateKopPerHour int64       `json:"demurrage_rate_kop_per_hour"`
		FreeMinutes             int64       `json:"free_minutes"`
		PenaltyKop              int64       `json:"penalty_kop"`
	} `json:"terms"`
	DemurrageMinutes int64   `json:"demurrage_minutes"`
	BillableMinutes  *int64  `json:"billable_minutes"`
	BillableByZone   []int64 `json:"billable_by_zone"`
	Expect           *struct {
		BillableMinutes int64 `json:"billable_minutes"`
		DemurrageKop    int64 `json:"demurrage_kop"`
		AmountKop       int64 `json:"amount_kop"`
	} `json:"expect"`
	ExpectError bool `json:"expect_error"`
}

// Те же векторы, что в tests/dlt/contract.test.mjs — JS и Go обязаны совпадать.
func TestFormulaVectors(t *testing.T) {
	raw, err := os.ReadFile("../testdata/formula_vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct{ Vectors []vector }
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Vectors) < 10 {
		t.Fatalf("мало векторов: %d", len(f.Vectors))
	}
	for _, v := range f.Vectors {
		freight, ferr := v.Terms.FreightKop.Int64() // дробные копейки (100.5) → ошибка, как в JS
		terms := Terms{FreightKop: freight, DemurrageRateKopPerHour: v.Terms.DemurrageRateKopPerHour, FreeMinutes: v.Terms.FreeMinutes, PenaltyKop: v.Terms.PenaltyKop}
		s, err := ComputeSettlement(terms, v.DemurrageMinutes, v.BillableMinutes, v.BillableByZone)
		if v.ExpectError {
			if err == nil && ferr == nil {
				t.Errorf("%s: ожидалась ошибка, получено %+v", v.Name, s)
			}
			continue
		}
		if err != nil || ferr != nil {
			t.Errorf("%s: неожиданная ошибка %v %v", v.Name, err, ferr)
			continue
		}
		if s.BillableMinutes != v.Expect.BillableMinutes || s.DemurrageKop != v.Expect.DemurrageKop || s.AmountKop != v.Expect.AmountKop {
			t.Errorf("%s: got %+v, want %+v", v.Name, s, *v.Expect)
		}
	}
}

func i64(v int64) *int64 { return &v }

var H = map[string]string{"etrn": strings.Repeat("1", 64), "upd": strings.Repeat("2", 64), "weight_photo": strings.Repeat("3", 64)}

func ready() *OrderState {
	return &OrderState{
		OrderID:          "ORD-1",
		Terms:            &Terms{FreightKop: 8_000_000, DemurrageRateKopPerHour: 120_000, FreeMinutes: 240, PenaltyKop: 250_000},
		DocHashes:        map[string]string{"etrn": H["etrn"], "upd": H["upd"], "weight_photo": H["weight_photo"]},
		Status:           "unloaded",
		LoadedAt:         "2026-12-05T08:00:00.000Z",
		UnloadedAt:       "2026-12-05T20:00:00.000Z",
		DemurrageMinutes: 330,
	}
}

func TestVerifyAndAuthorizeOK(t *testing.T) {
	r := VerifyAndAuthorize(VerifyInput{OrderID: "ORD-1", State: ready(), Presented: H, ClaimedAmountKop: i64(7_930_000)}, "2026-12-06T12:00:00.000Z")
	if !r.OK || r.AmountKop != 7_930_000 || r.Signal == nil || r.Signal.Type != "PaymentAuthorized" {
		t.Fatalf("unexpected: %+v", r)
	}
	if r.Breakdown.DemurrageKop != 180_000 || r.Breakdown.BillableMinutes != 90 {
		t.Fatalf("breakdown: %+v", r.Breakdown)
	}
}

func codes(r Result) string {
	out := []string{}
	for _, x := range r.Reasons {
		out = append(out, x.Code)
	}
	return strings.Join(out, ",")
}

func TestVerifyAndAuthorizeRejections(t *testing.T) {
	now := "2026-12-06T12:00:00.000Z"
	cases := []struct {
		name string
		mut  func(s *OrderState, in *VerifyInput)
		want string
	}{
		{"нет УПД", func(s *OrderState, _ *VerifyInput) { delete(s.DocHashes, "upd") }, "MISSING_DOC_HASH"},
		{"подменён УПД", func(_ *OrderState, in *VerifyInput) {
			in.Presented = map[string]string{"etrn": H["etrn"], "upd": strings.Repeat("f", 64), "weight_photo": H["weight_photo"]}
		}, "HASH_MISMATCH"},
		{"спор", func(s *OrderState, _ *VerifyInput) { s.Status = "dispute" }, "DISPUTED"},
		{"оплачен", func(s *OrderState, _ *VerifyInput) { s.Status = "paid" }, "ALREADY_PAID"},
		{"в пути", func(s *OrderState, _ *VerifyInput) { s.Status = "in_transit" }, "STATUS_NOT_UNLOADED"},
		{"выгрузка раньше погрузки", func(s *OrderState, _ *VerifyInput) { s.UnloadedAt = "2026-12-05T07:00:00.000Z" }, "TIMELINE_INVALID"},
		{"сумма не та", func(_ *OrderState, in *VerifyInput) { in.ClaimedAmountKop = i64(1) }, "AMOUNT_MISMATCH"},
		{"штраф больше", func(s *OrderState, _ *VerifyInput) { s.Terms.PenaltyKop = 9_000_000 }, "PENALTY_EXCEEDS_AMOUNT"},
		{"нет условий", func(s *OrderState, _ *VerifyInput) { s.Terms = nil }, "MISSING_TERMS"},
	}
	for _, c := range cases {
		s := ready()
		in := VerifyInput{OrderID: "ORD-1", State: s}
		c.mut(s, &in)
		r := VerifyAndAuthorize(in, now)
		if r.OK || codes(r) != c.want {
			t.Errorf("%s: got ok=%v codes=%s, want %s", c.name, r.OK, codes(r), c.want)
		}
	}
}

func TestIdempotentAuthorization(t *testing.T) {
	s := ready()
	s.Authorization = &Authorization{Settlement: Settlement{AmountKop: 7_930_000}, At: "2026-12-06T12:00:00.000Z"}
	r := VerifyAndAuthorize(VerifyInput{OrderID: "ORD-1", State: s}, "2026-12-07T00:00:00.000Z")
	if !r.OK || !r.Duplicate || r.Signal != nil || r.AmountKop != 7_930_000 {
		t.Fatalf("unexpected: %+v", r)
	}
}

func TestValidateRecordRejectsPII(t *testing.T) {
	bad := []string{
		`{"schema":"rk.dlt.v1","kind":"status","order_id":"ORD-1","at":"2026-12-05T10:00:00Z","status":"paid","driver_name":"x"}`,
		`{"schema":"rk.dlt.v1","kind":"status","order_id":"Иванов И.И.","at":"2026-12-05T10:00:00Z","status":"paid"}`,
		`{"schema":"rk.dlt.v1","kind":"status","order_id":"ORD-79123456789","at":"2026-12-05T10:00:00Z","status":"paid"}`,
		`{"schema":"rk.dlt.v1","kind":"status","order_id":"A123BC66","at":"2026-12-05T10:00:00Z","status":"paid"}`,
		`{"schema":"rk.dlt.v1","kind":"status","order_id":"ivan@mail.ru","at":"2026-12-05T10:00:00Z","status":"paid"}`,
		`{"schema":"rk.dlt.v1","kind":"status","order_id":"ORD-1","at":"2026-12-05T10:00:00Z","status":"Выгружен"}`,
		`{"schema":"rk.dlt.v1","kind":"terms","order_id":"ORD-1","at":"2026-12-05T10:00:00Z","freight_kop":10.5}`,
		`{"schema":"rk.dlt.v1","kind":"document","order_id":"ORD-1","at":"2026-12-05T10:00:00Z","doc_type":"etrn"}`,
	}
	for _, b := range bad {
		if r, errs := ValidateRecordJSON([]byte(b)); r != nil || len(errs) == 0 {
			t.Errorf("должна быть отклонена: %s", b)
		} else {
			for _, e := range errs {
				if strings.Contains(e.String(), "Иванов") || strings.Contains(e.String(), "79123456789") {
					t.Errorf("значение ПДн попало в ошибку: %s", e)
				}
			}
		}
	}
}

func TestValidateRecordOK(t *testing.T) {
	ok := []string{
		`{"schema":"rk.dlt.v1","kind":"document","order_id":"550e8400-e29b-41d4-a716-446655440000","at":"2026-12-05T10:00:00Z","doc_type":"upd","doc_hash":"A123BC77` + strings.Repeat("0", 56) + `"}`,
		`{"schema":"rk.dlt.v1","kind":"demurrage","order_id":"ORD-2026-000123","at":"2026-12-05T10:00:00.5Z","demurrage_minutes":300,"billable_minutes":60}`,
		`{"schema":"rk.dlt.v1","kind":"rejection","order_id":"ORD-1","at":"2026-12-05T10:00:00Z","reason_codes":["HASH_MISMATCH","HASH_MISMATCH"],"contract_version":"rk-contract-1"}`,
	}
	for _, b := range ok {
		r, errs := ValidateRecordJSON([]byte(b))
		if r == nil {
			t.Errorf("должна пройти: %s → %v", b, errs)
			continue
		}
		if r.Kind == "document" && r.DocHash != strings.ToLower(r.DocHash) {
			t.Errorf("хэш не нормализован")
		}
		if r.Kind == "demurrage" && r.At != "2026-12-05T10:00:00.500Z" {
			t.Errorf("время не нормализовано: %s", r.At)
		}
		if r.Kind == "rejection" && len(r.ReasonCodes) != 1 {
			t.Errorf("дубли причин не убраны")
		}
	}
}

func TestFold(t *testing.T) {
	at := "2026-12-05T10:00:00.000Z"
	s := FoldOrderState([]Record{
		{Kind: "terms", OrderID: "O", At: at, FreightKop: i64(100), DemurrageRateKopPerHour: i64(60), FreeMinutes: i64(0)},
		{Kind: "terms", OrderID: "O", At: at, FreightKop: i64(200), PenaltyKop: i64(5)},
		{Kind: "document", OrderID: "O", At: at, DocType: "etrn", DocHash: H["etrn"]},
		{Kind: "demurrage", OrderID: "O", At: at, DemurrageMinutes: i64(30), BillableMinutes: i64(15)},
	})
	if s.Terms.FreightKop != 200 || s.Terms.DemurrageRateKopPerHour != 60 || s.Terms.FreeMinutes != 0 || s.Terms.PenaltyKop != 5 {
		t.Fatalf("terms: %+v", s.Terms)
	}
	if *s.BillableMinutes != 15 || s.DocHashes["etrn"] != H["etrn"] {
		t.Fatalf("fold: %+v", s)
	}
}
