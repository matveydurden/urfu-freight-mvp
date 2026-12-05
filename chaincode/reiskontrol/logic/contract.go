package logic

import (
	"errors"
	"strings"
	"time"
)

const DefaultFreeMinutes = int64(240)

// Terms — условия расчёта рейса (копейки, минуты).
type Terms struct {
	FreightKop              int64 `json:"freight_kop"`
	DemurrageRateKopPerHour int64 `json:"demurrage_rate_kop_per_hour"`
	FreeMinutes             int64 `json:"free_minutes"`
	PenaltyKop              int64 `json:"penalty_kop"`
}

// Settlement — результат формулы «фрахт + простой − штраф».
type Settlement struct {
	FreightKop      int64 `json:"freight_kop"`
	DemurrageKop    int64 `json:"demurrage_kop"`
	PenaltyKop      int64 `json:"penalty_kop"`
	BillableMinutes int64 `json:"billable_minutes"`
	AmountKop       int64 `json:"amount_kop"`
}

func validKop(v int64) bool     { return v >= 0 && v <= MaxKop }
func validMinutes(v int64) bool { return v >= 0 && v <= MaxMinutes }

// ComputeSettlement — формула (идентична computeSettlement в contract.mjs):
//
//	billable  = billableOverride, иначе max(0, demurrage − free)
//	demurrage = floor((billable × rate + 30) / 60)   — до копейки, половина вверх
//	amount    = freight + demurrage − penalty         — может быть < 0, отказ решает VerifyAndAuthorize
//
// billable ≤ 1e5, rate ≤ 1e12 → произведение ≤ 1e17 < 9.2e18 (int64) — переполнения нет.
//
// byZone (минуты к оплате по точкам погрузки/выгрузки) — если задан, округление по каждой точке и сумма
// (как calcDemurrage модуля driver при scope=per_zone).
func ComputeSettlement(t Terms, demurrageMinutes int64, billableOverride *int64, byZone []int64) (Settlement, error) {
	if !validKop(t.FreightKop) || !validKop(t.DemurrageRateKopPerHour) || !validKop(t.PenaltyKop) {
		return Settlement{}, errors.New("суммы: ожидается целое ≥ 0 копеек")
	}
	if !validMinutes(t.FreeMinutes) || !validMinutes(demurrageMinutes) {
		return Settlement{}, errors.New("минуты: ожидается целое ≥ 0")
	}
	var billable, demurrage int64
	roundKop := func(m int64) int64 { return (m*t.DemurrageRateKopPerHour + 30) / 60 }
	if len(byZone) > 0 {
		for _, m := range byZone {
			if !validMinutes(m) {
				return Settlement{}, errors.New("billable_by_zone: ожидается целое ≥ 0")
			}
			billable += m
			demurrage += roundKop(m)
		}
		if !validMinutes(billable) {
			return Settlement{}, errors.New("billable_minutes: переполнение")
		}
	} else if billableOverride != nil {
		if !validMinutes(*billableOverride) {
			return Settlement{}, errors.New("billable_minutes: ожидается целое ≥ 0")
		}
		billable = *billableOverride
	} else if demurrageMinutes > t.FreeMinutes {
		billable = demurrageMinutes - t.FreeMinutes
	}
	if len(byZone) == 0 {
		demurrage = roundKop(billable)
	}
	if !validKop(demurrage) {
		return Settlement{}, errors.New("demurrage_kop: переполнение")
	}
	return Settlement{
		FreightKop:      t.FreightKop,
		DemurrageKop:    demurrage,
		PenaltyKop:      t.PenaltyKop,
		BillableMinutes: billable,
		AmountKop:       t.FreightKop + demurrage - t.PenaltyKop,
	}, nil
}

// Authorization — уже выданное решение (из записи kind=authorization).
type Authorization struct {
	Settlement
	At string `json:"at"`
}

// OrderState — свёртка записей рейса (foldOrderState в JS).
type OrderState struct {
	OrderID          string            `json:"order_id"`
	Terms            *Terms            `json:"terms"`
	DocHashes        map[string]string `json:"doc_hashes"`
	Status           string            `json:"status"`
	LoadedAt         string            `json:"loaded_at"`
	UnloadedAt       string            `json:"unloaded_at"`
	DemurrageMinutes int64             `json:"demurrage_minutes"`
	BillableMinutes  *int64            `json:"billable_minutes"`
	BillableByZone   []int64           `json:"billable_by_zone"`
	Authorization    *Authorization    `json:"authorization"`
	Rejections       int               `json:"rejections"`
}

func val(p *int64, d int64) int64 {
	if p == nil {
		return d
	}
	return *p
}

// FoldOrderState — последняя запись каждого вида выигрывает; terms дополняются предыдущими.
func FoldOrderState(records []Record) OrderState {
	s := OrderState{DocHashes: map[string]string{}}
	for _, r := range records {
		if s.OrderID == "" {
			s.OrderID = r.OrderID
		}
		switch r.Kind {
		case "terms":
			prev := s.Terms
			t := Terms{FreightKop: val(r.FreightKop, 0), FreeMinutes: DefaultFreeMinutes}
			if prev != nil {
				t.DemurrageRateKopPerHour, t.FreeMinutes, t.PenaltyKop = prev.DemurrageRateKopPerHour, prev.FreeMinutes, prev.PenaltyKop
			}
			t.DemurrageRateKopPerHour = val(r.DemurrageRateKopPerHour, t.DemurrageRateKopPerHour)
			t.FreeMinutes = val(r.FreeMinutes, t.FreeMinutes)
			t.PenaltyKop = val(r.PenaltyKop, t.PenaltyKop)
			s.Terms = &t
		case "document":
			s.DocHashes[r.DocType] = r.DocHash
		case "status":
			s.Status = r.Status
		case "loading":
			s.LoadedAt = r.LoadedAt
		case "unloading":
			s.UnloadedAt = r.UnloadedAt
		case "demurrage":
			s.DemurrageMinutes = val(r.DemurrageMinutes, 0)
			s.BillableMinutes = r.BillableMinutes
			s.BillableByZone = nil
			if r.LoadingBillableMinutes != nil || r.UnloadingBillable != nil {
				s.BillableByZone = []int64{val(r.LoadingBillableMinutes, 0), val(r.UnloadingBillable, 0)}
			}
		case "authorization":
			s.Authorization = &Authorization{Settlement: Settlement{
				AmountKop: val(r.AmountKop, 0), FreightKop: val(r.FreightKop, 0), DemurrageKop: val(r.DemurrageKop, 0),
				PenaltyKop: val(r.PenaltyKop, 0), BillableMinutes: val(r.BillableMinutes, 0),
			}, At: r.At}
		case "rejection":
			s.Rejections++
		}
	}
	return s
}

// Reason — причина отказа.
type Reason struct {
	Code     string `json:"code"`
	DocType  string `json:"doc_type,omitempty"`
	Expected any    `json:"expected,omitempty"`
	Actual   any    `json:"actual,omitempty"`
	Detail   string `json:"detail,omitempty"`
}

// Signal — PaymentAuthorized для платёжного сервиса банка.
type Signal struct {
	Type         string            `json:"type"`
	OrderID      string            `json:"order_id"`
	AmountKop    int64             `json:"amount_kop"`
	Breakdown    Breakdown         `json:"breakdown"`
	DocHashes    map[string]string `json:"doc_hashes"`
	AuthorizedAt string            `json:"authorized_at"`
}

type Breakdown struct {
	FreightKop      int64 `json:"freight_kop"`
	DemurrageKop    int64 `json:"demurrage_kop"`
	PenaltyKop      int64 `json:"penalty_kop"`
	BillableMinutes int64 `json:"billable_minutes"`
}

// Result — решение контракта.
type Result struct {
	OK              bool       `json:"ok"`
	Decision        string     `json:"decision"`
	Duplicate       bool       `json:"duplicate"`
	OrderID         string     `json:"order_id"`
	ContractVersion string     `json:"contract_version"`
	AmountKop       int64      `json:"amount_kop,omitempty"`
	Breakdown       *Breakdown `json:"breakdown,omitempty"`
	Reasons         []Reason   `json:"reasons,omitempty"`
	At              string     `json:"at"`
	Signal          *Signal    `json:"signal,omitempty"`
}

// VerifyInput — вход VerifyAndAuthorize.
type VerifyInput struct {
	OrderID          string
	State            *OrderState
	Presented        map[string]string // nil — режим «только наличие»
	ReplicaDocHashes map[string]string // nil — не сверять (в Fabric реплики сверяет сам протокол)
	ClaimedAmountKop *int64            // nil — не сверять
	RequiredDocs     []string
}

// VerifyAndAuthorize — порт verifyAndAuthorize из contract.mjs (тот же порядок проверок и коды причин).
func VerifyAndAuthorize(in VerifyInput, now string) Result {
	res := Result{OrderID: in.OrderID, ContractVersion: ContractVersion, At: now, Decision: "rejected"}
	if in.OrderID == "" || in.State == nil || now == "" {
		res.Reasons = []Reason{{Code: "INVALID_INPUT"}}
		return res
	}
	s := in.State
	if s.Authorization != nil {
		a := s.Authorization
		return Result{
			OK: true, Decision: "authorized", Duplicate: true, OrderID: in.OrderID, ContractVersion: ContractVersion,
			AmountKop: a.AmountKop, At: a.At,
			Breakdown: &Breakdown{FreightKop: a.FreightKop, DemurrageKop: a.DemurrageKop, PenaltyKop: a.PenaltyKop, BillableMinutes: a.BillableMinutes},
		}
	}
	required := in.RequiredDocs
	if len(required) == 0 {
		required = DocTypes
	}
	var reasons []Reason
	switch s.Status {
	case "dispute":
		reasons = append(reasons, Reason{Code: "DISPUTED"})
	case "paid":
		reasons = append(reasons, Reason{Code: "ALREADY_PAID"})
	case "cancelled":
		reasons = append(reasons, Reason{Code: "CANCELLED"})
	case "unloaded":
	default:
		reasons = append(reasons, Reason{Code: "STATUS_NOT_UNLOADED", Actual: s.Status})
	}
	for _, t := range required {
		anchored := s.DocHashes[t]
		if anchored == "" {
			reasons = append(reasons, Reason{Code: "MISSING_DOC_HASH", DocType: t})
			continue
		}
		if in.Presented != nil {
			p := strings.ToLower(in.Presented[t])
			if p != anchored {
				reasons = append(reasons, Reason{Code: "HASH_MISMATCH", DocType: t, Expected: anchored, Actual: p})
			}
		}
		if in.ReplicaDocHashes != nil && in.ReplicaDocHashes[t] != anchored {
			reasons = append(reasons, Reason{Code: "REPLICA_MISMATCH", DocType: t, Expected: anchored, Actual: in.ReplicaDocHashes[t]})
		}
	}
	if s.LoadedAt == "" || s.UnloadedAt == "" {
		reasons = append(reasons, Reason{Code: "TIMELINE_MISSING"})
	} else {
		l, e1 := time.Parse(time.RFC3339Nano, s.LoadedAt)
		u, e2 := time.Parse(time.RFC3339Nano, s.UnloadedAt)
		if e1 != nil || e2 != nil || u.Before(l) {
			reasons = append(reasons, Reason{Code: "TIMELINE_INVALID"})
		}
	}
	var st *Settlement
	if s.Terms == nil {
		reasons = append(reasons, Reason{Code: "MISSING_TERMS"})
	} else {
		if s.BillableMinutes != nil && *s.BillableMinutes > s.DemurrageMinutes {
			reasons = append(reasons, Reason{Code: "DEMURRAGE_INCONSISTENT"})
		} else if len(s.BillableByZone) > 0 && s.BillableMinutes != nil {
			var sum int64
			for _, m := range s.BillableByZone {
				sum += m
			}
			if sum != *s.BillableMinutes {
				reasons = append(reasons, Reason{Code: "DEMURRAGE_INCONSISTENT"})
			}
		}
		calc, err := ComputeSettlement(*s.Terms, s.DemurrageMinutes, s.BillableMinutes, s.BillableByZone)
		if err != nil {
			reasons = append(reasons, Reason{Code: "INVALID_INPUT", Detail: err.Error()})
		} else {
			st = &calc
			if calc.AmountKop < 0 {
				reasons = append(reasons, Reason{Code: "PENALTY_EXCEEDS_AMOUNT", Actual: calc.AmountKop})
			} else if in.ClaimedAmountKop != nil && *in.ClaimedAmountKop != calc.AmountKop {
				reasons = append(reasons, Reason{Code: "AMOUNT_MISMATCH", Expected: calc.AmountKop, Actual: *in.ClaimedAmountKop})
			}
		}
	}
	if len(reasons) > 0 {
		res.Reasons = reasons
		return res
	}
	b := Breakdown{FreightKop: st.FreightKop, DemurrageKop: st.DemurrageKop, PenaltyKop: st.PenaltyKop, BillableMinutes: st.BillableMinutes}
	docs := map[string]string{}
	for _, t := range required {
		docs[t] = s.DocHashes[t]
	}
	return Result{
		OK: true, Decision: "authorized", OrderID: in.OrderID, ContractVersion: ContractVersion, AmountKop: st.AmountKop,
		Breakdown: &b, At: now,
		Signal: &Signal{Type: "PaymentAuthorized", OrderID: in.OrderID, AmountKop: st.AmountKop, Breakdown: b, DocHashes: docs, AuthorizedAt: now},
	}
}
