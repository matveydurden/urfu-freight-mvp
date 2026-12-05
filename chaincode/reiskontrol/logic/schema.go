// Package logic — чистая логика chaincode «РейсКонтроль» без зависимостей от Fabric:
// схема записи rk.dlt.v1 (allowlist + запрет ПДн) и смарт-контракт VerifyAndAuthorize.
// Это порт src/modules/dlt/record-schema.mjs и src/modules/dlt/contract.mjs; общие тест-векторы —
// ../testdata/formula_vectors.json. Пакет тестируется офлайн: `cd chaincode/reiskontrol/logic && go test ./...`.
package logic

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	SchemaVersion   = "rk.dlt.v1"
	ContractVersion = "rk-contract-1"
	MaxKop          = int64(1_000_000_000_000)
	MaxMinutes      = int64(100_000)
	MaxRecordBytes  = 2048
)

var (
	OrderStatuses = []string{"created", "reserved", "assigned", "loading", "in_transit", "unloaded", "paid", "dispute", "cancelled"}
	DocTypes      = []string{"etrn", "upd", "weight_photo"}
	Kinds         = []string{"terms", "document", "status", "loading", "unloading", "demurrage", "authorization", "rejection"}
	ReasonCodes   = []string{
		"MISSING_TERMS", "MISSING_DOC_HASH", "HASH_MISMATCH", "REPLICA_MISMATCH", "STATUS_NOT_UNLOADED", "DISPUTED",
		"CANCELLED", "DEMURRAGE_INCONSISTENT", "ALREADY_PAID", "TIMELINE_MISSING", "TIMELINE_INVALID", "AMOUNT_MISMATCH",
		"PENALTY_EXCEEDS_AMOUNT", "INVALID_INPUT",
	}
	SourceEvents = []string{
		"order.created", "order.reserved", "order.status_changed", "document.signed", "demurrage.accrued",
		"telemetry.added", "dispute.opened", "payment.settled", "manual", "contract",
	}
)

type fieldType int

const (
	tConst fieldType = iota
	tEnum
	tEnumList
	tSha256
	tISO
	tInt
	tOrderID
)

type fieldSpec struct {
	t      fieldType
	values []string
	max    int64
}

var fieldSpecs = map[string]fieldSpec{
	"schema":                      {t: tConst, values: []string{SchemaVersion}},
	"kind":                        {t: tEnum, values: Kinds},
	"order_id":                    {t: tOrderID},
	"at":                          {t: tISO},
	"source_event":                {t: tEnum, values: SourceEvents},
	"status":                      {t: tEnum, values: OrderStatuses},
	"doc_type":                    {t: tEnum, values: DocTypes},
	"doc_hash":                    {t: tSha256},
	"loaded_at":                   {t: tISO},
	"unloaded_at":                 {t: tISO},
	"demurrage_minutes":           {t: tInt, max: MaxMinutes},
	"free_minutes":                {t: tInt, max: MaxMinutes},
	"billable_minutes":            {t: tInt, max: MaxMinutes},
	"loading_billable_minutes":    {t: tInt, max: MaxMinutes},
	"unloading_billable_minutes":  {t: tInt, max: MaxMinutes},
	"freight_kop":                 {t: tInt, max: MaxKop},
	"demurrage_rate_kop_per_hour": {t: tInt, max: MaxKop},
	"demurrage_kop":               {t: tInt, max: MaxKop},
	"penalty_kop":                 {t: tInt, max: MaxKop},
	"amount_kop":                  {t: tInt, max: MaxKop},
	"reason_codes":                {t: tEnumList, values: ReasonCodes},
	"contract_version":            {t: tEnum, values: []string{ContractVersion}},
}

type kindSpec struct{ required, optional []string }

var kindSpecs = map[string]kindSpec{
	"terms":         {required: []string{"freight_kop"}, optional: []string{"demurrage_rate_kop_per_hour", "free_minutes", "penalty_kop"}},
	"document":      {required: []string{"doc_type", "doc_hash"}},
	"status":        {required: []string{"status"}},
	"loading":       {required: []string{"loaded_at"}},
	"unloading":     {required: []string{"unloaded_at"}},
	"demurrage":     {required: []string{"demurrage_minutes"}, optional: []string{"billable_minutes", "loading_billable_minutes", "unloading_billable_minutes"}},
	"authorization": {required: []string{"amount_kop", "freight_kop", "demurrage_kop", "penalty_kop", "billable_minutes", "contract_version"}},
	"rejection":     {required: []string{"reason_codes", "contract_version"}},
}

var commonRequired = []string{"schema", "kind", "order_id", "at"}
var commonOptional = []string{"source_event"}

// FieldError — ошибка валидации; значение поля НЕ включается (чтобы ПДн не попали в логи peer).
type FieldError struct {
	Field string `json:"field"`
	Code  string `json:"code"`
	PII   string `json:"pii,omitempty"`
}

func (e FieldError) String() string {
	if e.PII != "" {
		return fmt.Sprintf("%s:%s(%s)", e.Field, e.Code, e.PII)
	}
	return e.Field + ":" + e.Code
}

// Record — типизированная запись rk.dlt.v1. Указатели — «поле отсутствует».
type Record struct {
	Schema                  string   `json:"schema"`
	Kind                    string   `json:"kind"`
	OrderID                 string   `json:"order_id"`
	At                      string   `json:"at"`
	SourceEvent             string   `json:"source_event,omitempty"`
	Status                  string   `json:"status,omitempty"`
	DocType                 string   `json:"doc_type,omitempty"`
	DocHash                 string   `json:"doc_hash,omitempty"`
	LoadedAt                string   `json:"loaded_at,omitempty"`
	UnloadedAt              string   `json:"unloaded_at,omitempty"`
	DemurrageMinutes        *int64   `json:"demurrage_minutes,omitempty"`
	FreeMinutes             *int64   `json:"free_minutes,omitempty"`
	BillableMinutes         *int64   `json:"billable_minutes,omitempty"`
	LoadingBillableMinutes  *int64   `json:"loading_billable_minutes,omitempty"`
	UnloadingBillable       *int64   `json:"unloading_billable_minutes,omitempty"`
	FreightKop              *int64   `json:"freight_kop,omitempty"`
	DemurrageRateKopPerHour *int64   `json:"demurrage_rate_kop_per_hour,omitempty"`
	DemurrageKop            *int64   `json:"demurrage_kop,omitempty"`
	PenaltyKop              *int64   `json:"penalty_kop,omitempty"`
	AmountKop               *int64   `json:"amount_kop,omitempty"`
	ReasonCodes             []string `json:"reason_codes,omitempty"`
	ContractVersion         string   `json:"contract_version,omitempty"`
}

var (
	uuidRe    = regexp.MustCompile(`^(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	orderIDRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$`)
	sha256Re  = regexp.MustCompile(`^[0-9a-f]{64}$`)
	isoRe     = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$`)
	digitsRe  = regexp.MustCompile(`\d+`)
	// RE2 без lookbehind: границы проверяем явными классами.
	piiRes = []struct {
		typ string
		re  *regexp.Regexp
	}{
		{"email", regexp.MustCompile(`[^\s@]+@[^\s@]+\.[^\s@]+`)},
		{"phone", regexp.MustCompile(`(^|[^0-9])(\+?7|8)[\s\-().:_]*\d{3}[\s\-().:_]*\d{3}[\s\-._]*\d{2}[\s\-._]*\d{2}($|[^0-9])`)},
		{"vehicle_plate", regexp.MustCompile(`(?i)(^|[^\pL\d])[АВЕКМНОРСТУХABEKMHOPCTYX][\s_]?\d{3}[\s_]?[АВЕКМНОРСТУХABEKMHOPCTYX]{2}[\s_]?\d{2,3}($|[^0-9])`)},
		{"vehicle_plate", regexp.MustCompile(`(?i)(^|[^\pL\d])[АВЕКМНОРСТУХABEKMHOPCTYX]{2}[\s_]?\d{4}[\s_]?\d{2,3}($|[^0-9])`)},
		{"fio", regexp.MustCompile(`\p{Lu}\p{Ll}+\s+\p{Lu}\.\s?\p{Lu}\.`)},
		{"fio", regexp.MustCompile(`\p{Lu}\p{Ll}+(ович|евич|ьич|овна|евна|ична|инична|оглы|кызы)($|[^\pL])`)},
		{"address", regexp.MustCompile(`(?i)(ул\.|улица|проспект|просп\.|пер\.|шоссе|кв\.|street|ulitsa|prospekt)`)},
		{"cyrillic_text", regexp.MustCompile(`[А-Яа-яЁё]`)},
		{"free_text", regexp.MustCompile(`\s`)},
	}
)

// IsValidPersonInn — контрольная сумма ИНН физлица (12 цифр).
func IsValidPersonInn(s string) bool {
	if len(s) != 12 {
		return false
	}
	d := make([]int, 12)
	for i, c := range s {
		if c < '0' || c > '9' {
			return false
		}
		d[i] = int(c - '0')
	}
	k1 := []int{7, 2, 4, 10, 3, 5, 9, 4, 6, 8}
	k2 := []int{3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8}
	s1, s2 := 0, 0
	for i, k := range k1 {
		s1 += k * d[i]
	}
	for i, k := range k2 {
		s2 += k * d[i]
	}
	return (s1%11)%10 == d[10] && (s2%11)%10 == d[11]
}

// DetectPII возвращает типы признаков ПДн в строке (без самих значений).
func DetectPII(v string) []string {
	found := map[string]bool{}
	for _, run := range digitsRe.FindAllString(v, -1) {
		if len(run) == 12 && IsValidPersonInn(run) {
			found["inn_person"] = true
		} else if len(run) >= 9 {
			found["long_digit_sequence"] = true
		}
	}
	for _, p := range piiRes {
		if p.re.MatchString(v) {
			found[p.typ] = true
		}
	}
	out := make([]string, 0, len(found))
	for k := range found {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// NormalizeISO приводит ISO-8601 UTC к виду 2006-01-02T15:04:05.000Z (как Date.toISOString в JS).
func NormalizeISO(v string) (string, bool) {
	if !isoRe.MatchString(v) {
		return "", false
	}
	t, err := time.Parse(time.RFC3339Nano, v)
	if err != nil {
		return "", false
	}
	return t.UTC().Format("2006-01-02T15:04:05.000Z"), true
}

// ValidateRecordJSON проверяет запись: allowlist полей, форматы, обязательность, признаки ПДн, размер.
func ValidateRecordJSON(raw []byte) (*Record, []FieldError) {
	var errs []FieldError
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil || m == nil {
		return nil, []FieldError{{Field: "-", Code: "NOT_AN_OBJECT"}}
	}
	kind, _ := m["kind"].(string)
	ks, ok := kindSpecs[kind]
	if !ok {
		errs = append(errs, FieldError{Field: "kind", Code: "INVALID_ENUM"})
	}
	required := append(append([]string{}, commonRequired...), ks.required...)
	allowed := map[string]bool{}
	for _, f := range append(append(append([]string{}, required...), commonOptional...), ks.optional...) {
		allowed[f] = true
	}
	norm := map[string]any{}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, f := range keys {
		v := m[f]
		if v == nil {
			continue
		}
		if !allowed[f] {
			errs = append(errs, FieldError{Field: f, Code: "FIELD_NOT_ALLOWED"})
			continue
		}
		spec := fieldSpecs[f]
		switch spec.t {
		case tConst, tEnum:
			s, _ := v.(string)
			if !contains(spec.values, s) {
				code := "INVALID_ENUM"
				if spec.t == tConst {
					code = "INVALID_VALUE"
				}
				errs = append(errs, FieldError{Field: f, Code: code})
			}
			norm[f] = s
		case tEnumList:
			arr, ok := v.([]any)
			if !ok || len(arr) == 0 || len(arr) > len(spec.values) {
				errs = append(errs, FieldError{Field: f, Code: "INVALID_LIST"})
				continue
			}
			seen := map[string]bool{}
			out := []string{}
			for _, x := range arr {
				s, _ := x.(string)
				if !contains(spec.values, s) {
					errs = append(errs, FieldError{Field: f, Code: "INVALID_ENUM"})
					continue
				}
				if !seen[s] {
					seen[s] = true
					out = append(out, s)
				}
			}
			norm[f] = out
		case tSha256:
			s, _ := v.(string)
			s = strings.ToLower(s)
			if !sha256Re.MatchString(s) {
				errs = append(errs, FieldError{Field: f, Code: "INVALID_SHA256"})
			}
			norm[f] = s
		case tISO:
			s, _ := v.(string)
			n, ok := NormalizeISO(s)
			if !ok {
				errs = append(errs, FieldError{Field: f, Code: "INVALID_TIMESTAMP"})
			}
			norm[f] = n
		case tInt:
			num, ok := v.(json.Number)
			i, err := num.Int64()
			if !ok || err != nil || i < 0 || i > spec.max {
				errs = append(errs, FieldError{Field: f, Code: "INVALID_INTEGER"})
			}
			norm[f] = i
		case tOrderID:
			s, _ := v.(string)
			if !(uuidRe.MatchString(s) || orderIDRe.MatchString(s)) {
				errs = append(errs, FieldError{Field: f, Code: "INVALID_ORDER_ID"})
			}
			norm[f] = s
		}
		// defense in depth: все строки, кроме SHA-256 и UUID, — через детектор ПДн
		if s, ok := v.(string); ok && spec.t != tSha256 && !(spec.t == tOrderID && uuidRe.MatchString(s)) {
			for _, p := range DetectPII(s) {
				errs = append(errs, FieldError{Field: f, Code: "PII_DETECTED", PII: p})
			}
		}
	}
	for _, f := range required {
		if v, ok := m[f]; !ok || v == nil {
			errs = append(errs, FieldError{Field: f, Code: "REQUIRED"})
		}
	}
	if len(errs) > 0 {
		return nil, errs
	}
	b, _ := json.Marshal(norm)
	if len(b) > MaxRecordBytes {
		return nil, []FieldError{{Field: "-", Code: "RECORD_TOO_LARGE"}}
	}
	var r Record
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, []FieldError{{Field: "-", Code: "NOT_AN_OBJECT"}}
	}
	return &r, nil
}
