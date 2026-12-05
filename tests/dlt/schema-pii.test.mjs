// Валидатор записи DLT: allowlist полей и отказ на признаки ПДн (152-ФЗ).
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRecord, assertValidRecord, detectPii, scanForPii, isValidPersonInn, DltValidationError, SCHEMA_VERSION } from '../../src/modules/dlt/record-schema.mjs';
import { createLocalLedger } from '../../src/modules/dlt/adapters/ledger.mjs';

const H = 'a'.repeat(64);
const ORDER = '3f2b8c1e-7a4d-4e9b-9c2a-1d5e6f7a8b9c';
const base = (extra) => ({ schema: SCHEMA_VERSION, order_id: ORDER, at: '2026-12-05T10:00:00.000Z', ...extra });

// Валидный ИНН физлица (12 цифр с верной контрольной суммой) — собираем, чтобы не хранить «настоящий».
function makePersonInn(prefix10) {
  const d = prefix10.split('').map(Number);
  const k1 = [7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
  const c1 = (k1.reduce((s, k, i) => s + k * d[i], 0) % 11) % 10;
  const k2 = [3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
  const c2 = (k2.reduce((s, k, i) => s + k * [...d, c1][i], 0) % 11) % 10;
  return `${prefix10}${c1}${c2}`;
}

test('валидные записи всех видов проходят', () => {
  const ok = [
    base({ kind: 'terms', freight_kop: 5_000_000, demurrage_rate_kop_per_hour: 100_000, free_minutes: 240, penalty_kop: 0 }),
    base({ kind: 'document', doc_type: 'etrn', doc_hash: H }),
    base({ kind: 'document', doc_type: 'weight_photo', doc_hash: H.toUpperCase() }),
    base({ kind: 'status', status: 'unloaded' }),
    base({ kind: 'loading', loaded_at: '2026-12-05T08:00:00Z' }),
    base({ kind: 'unloading', unloaded_at: '2026-12-05T18:30:00.5Z' }),
    base({ kind: 'demurrage', demurrage_minutes: 300, billable_minutes: 60 }),
    base({ kind: 'authorization', amount_kop: 1, freight_kop: 1, demurrage_kop: 0, penalty_kop: 0, billable_minutes: 0, contract_version: 'rk-contract-1' }),
    base({ kind: 'rejection', reason_codes: ['HASH_MISMATCH', 'HASH_MISMATCH'], contract_version: 'rk-contract-1' }),
    base({ kind: 'status', status: 'paid', order_id: 'ORD-2026-000123' }),
  ];
  for (const r of ok) {
    const res = validateRecord(r);
    assert.equal(res.ok, true, `${r.kind}: ${JSON.stringify(res.errors)}`);
  }
  // нормализация
  assert.equal(validateRecord(ok[2]).record.doc_hash, H);
  assert.equal(validateRecord(ok[4]).record.loaded_at, '2026-12-05T08:00:00.000Z');
  assert.deepEqual(validateRecord(ok[8]).record.reason_codes, ['HASH_MISMATCH']);
});

test('allowlist: лишние поля отклоняются, поля-ПДн помечаются PII_FIELD', () => {
  const r = validateRecord(base({ kind: 'status', status: 'paid', driver_name: 'x', comment: 'y', phone: '1' }));
  assert.equal(r.ok, false);
  const codes = Object.fromEntries(r.errors.map((e) => [e.field, e.code]));
  assert.equal(codes.driver_name, 'PII_FIELD');
  assert.equal(codes.phone, 'PII_FIELD');
  assert.equal(codes.comment, 'FIELD_NOT_ALLOWED');
  // поле чужого вида тоже нельзя
  assert.equal(validateRecord(base({ kind: 'status', status: 'paid', doc_hash: H })).ok, false);
});

test('обязательные поля и форматы', () => {
  assert.equal(validateRecord(base({ kind: 'document', doc_type: 'etrn' })).errors[0].code, 'REQUIRED');
  assert.ok(validateRecord(base({ kind: 'document', doc_type: 'contract', doc_hash: H })).errors.some((e) => e.code === 'INVALID_ENUM'));
  assert.ok(validateRecord(base({ kind: 'document', doc_type: 'etrn', doc_hash: 'abc' })).errors.some((e) => e.code === 'INVALID_SHA256'));
  assert.ok(validateRecord(base({ kind: 'status', status: 'Выгружен' })).errors.some((e) => e.code === 'INVALID_ENUM'));
  assert.ok(validateRecord(base({ kind: 'demurrage', demurrage_minutes: -1 })).errors.some((e) => e.code === 'INVALID_INTEGER'));
  assert.ok(validateRecord(base({ kind: 'terms', freight_kop: 10.5 })).errors.some((e) => e.code === 'INVALID_INTEGER'));
  assert.ok(validateRecord(base({ kind: 'loading', loaded_at: '05.12.2026 10:00' })).errors.some((e) => e.code === 'INVALID_TIMESTAMP'));
  assert.ok(validateRecord(base({ kind: 'status', status: 'paid', schema: 'v0' })).errors.some((e) => e.code === 'INVALID_VALUE'));
  assert.equal(validateRecord(null).ok, false);
  assert.equal(validateRecord([]).ok, false);
});

test('ПДн в order_id отвергаются: ФИО, телефон, ИНН физлица, e-mail, адрес, госномер', () => {
  const inn = makePersonInn('0066004001');
  assert.equal(isValidPersonInn(inn), true);
  const cases = {
    fio: ['Иванов И.И.', 'И.И. Иванов', 'Сергеевич', 'Иван Петров'],
    phone: ['+7 (912) 345-67-89', '89123456789', '+79123456789', 'ORD-8-912-345-67-89'],
    inn_person: [inn, `ORD-${inn}`],
    email: ['driver@mail.ru', 'ORD-1-ivan.petrov@example.com'],
    address: ['ул. Ленина, д. 5', 'г. Екатеринбург', 'ulitsa_Lenina', 'проспект Мира 1'],
    vehicle_plate: ['А123ВС66', 'A123BC196', 'ORD-а777мр96', 'ВС1234_66'],
  };
  for (const [type, values] of Object.entries(cases)) {
    for (const v of values) {
      const res = validateRecord(base({ kind: 'status', status: 'paid', order_id: v }));
      assert.equal(res.ok, false, `${type}: «${v}» должен быть отклонён`);
      assert.ok(res.errors.some((e) => e.field === 'order_id'), `${type}: ошибка по order_id`);
      // значение ПДн не попадает в текст ошибки
      const err = (() => {
        try {
          assertValidRecord(base({ kind: 'status', status: 'paid', order_id: v }));
        } catch (e) {
          return e;
        }
        return null;
      })();
      assert.ok(err instanceof DltValidationError);
      assert.equal(err.statusCode, 422);
      assert.ok(!err.message.includes(v), 'ПДн не должны утекать в сообщение об ошибке');
    }
  }
});

test('детектор: конкретные типы признаков', () => {
  const types = (s) => detectPii(s).map((x) => x.type);
  assert.ok(types('Петров Иван Сергеевич').includes('fio'));
  assert.ok(types('+7 912 345-67-89').includes('phone'));
  assert.ok(types('ivan@example.org').includes('email'));
  assert.ok(types(makePersonInn('7700000001')).includes('inn_person'));
  assert.ok(types('123-456-789 01').includes('snils'));
  assert.ok(types('65 04 123456').includes('passport'));
  assert.ok(types('ул. Малышева, 51').includes('address'));
  assert.ok(types('Е001КХ66').includes('vehicle_plate'));
  assert.ok(types('a123bc77').includes('vehicle_plate'));
  // чистые идентификаторы — без признаков
  for (const ok of ['ORD-2026-000123', 'RK-17', 'order_42', 'trip:abc-DEF']) assert.deepEqual(detectPii(ok), [], ok);
});

test('UUID и SHA-256 не дают ложных срабатываний', () => {
  // хвост UUID из 12 цифр выглядел бы как ИНН — UUID-формат принимается целиком
  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  assert.equal(validateRecord(base({ kind: 'status', status: 'paid', order_id: uuid })).ok, true);
  // хэш вида a123bc77… выглядел бы как госномер — поле sha256 проверяется строгим форматом
  const h = `a123bc77${'0'.repeat(56)}`;
  assert.equal(validateRecord(base({ kind: 'document', doc_type: 'upd', doc_hash: h })).ok, true);
});

test('scanForPii находит ПДн в произвольном объекте (контроль выхода)', () => {
  const hits = scanForPii({ order_id: ORDER, nested: { driver: { full_name: 'Сафонов Илья', phone: '+79000002001' } }, list: ['test@test.ru'] });
  const types = new Set(hits.map((h) => h.type));
  assert.ok(types.has('pii_field_name'));
  assert.ok(types.has('fio'));
  assert.ok(types.has('phone'));
  assert.ok(types.has('email'));
  assert.deepEqual(scanForPii({ order_id: ORDER, doc_hash: H, at: '2026-12-05T10:00:00.000Z', amount_kop: 1 }), []);
});

test('реестр не принимает запись с ПДн и не создаёт блок', async () => {
  const ledger = await createLocalLedger({ store: 'memory' });
  await assert.rejects(
    ledger.append({ kind: 'status', order_id: ORDER, at: '2026-12-05T10:00:00.000Z', status: 'paid', driver_phone: '+79123456789' }),
    (e) => e instanceof DltValidationError && e.errors.some((x) => x.code === 'PII_FIELD'),
  );
  await assert.rejects(ledger.append({ kind: 'status', order_id: 'Иванов И.И.', at: '2026-12-05T10:00:00.000Z', status: 'paid' }), DltValidationError);
  assert.equal(await ledger.height(), 0);
});
