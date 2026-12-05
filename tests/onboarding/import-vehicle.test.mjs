import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, prepareImport, normalizePhone, normalizeRegion, hasFreightOkved } from '../../src/modules/onboarding/csv.mjs';
import { validateVehicle, normalizePlate, sniffStsFile } from '../../src/modules/onboarding/vehicle.mjs';
import { completeInn } from '../../src/modules/onboarding/inn.mjs';
import { signS3 } from '../../src/modules/onboarding/adapters/storage.mjs';

const A = completeInn('667100101');
const B = completeInn('6612345601');
const C = completeInn('745100102');

test('CSV: кавычки, ; внутри поля, BOM, CRLF', () => {
  const rows = parseCsv('﻿ИНН;Наименование\r\n123;"ООО ""Рога; и копыта"""\r\n\r\n');
  assert.deepEqual(rows, [['ИНН', 'Наименование'], ['123', 'ООО "Рога; и копыта"']]);
  assert.deepEqual(parseCsv('a,b\n1,2'), [['a', 'b'], ['1', '2']]);
});

test('Импорт реестра: только ОКВЭД 49.41, валидный ИНН, без дублей', () => {
  const csv = [
    'ИНН;Наименование;ОКВЭД;Телефон;Email;Регион',
    `${A};ООО «Урал-Груз»;49.41;8 (912) 000-00-01;info@ural-gruz.example;Свердловская область`,
    `${B};ИП Шилов С. Н.;49.41.1;+7 922 000 00 02;;74`,
    `${C};ООО «Склад»;52.10;;;`,
    `1234567890;ООО «Ошибка»;49.41;;;`,
    `${A};ООО «Дубль»;49.41;;;`,
  ].join('\n');
  const r = prepareImport(csv, { source: 'registry' });
  assert.equal(r.total, 5);
  assert.equal(r.accepted.length, 2);
  assert.equal(r.accepted[0].contact_phone, '+79120000001');
  assert.equal(r.accepted[0].region_code, '66');
  assert.equal(r.accepted[1].legal_form, 'IP');
  assert.deepEqual(r.rejected.map((x) => x.line), [4, 5, 6]);
  assert.match(r.rejected[0].reason, /ОКВЭД/);
  assert.match(r.rejected[2].reason, /Дубликат/);
});

test('Импорт тёплой базы: ОКВЭД необязателен, ошибки заголовка', () => {
  const r = prepareImport(`inn,name,phone\n${C},ООО «Склад»,89120000003`, { source: 'warm' });
  assert.equal(r.accepted.length, 1);
  assert.match(prepareImport('Наименование\nООО', {}).error, /ИНН/);
  assert.match(prepareImport('', {}).error, /пуст/);
});

test('Нормализация телефона, региона, ОКВЭД', () => {
  assert.equal(normalizePhone('8 912 000-00-01'), '+79120000001');
  assert.equal(normalizePhone('9120000001'), '+79120000001');
  assert.equal(normalizePhone('12345'), null);
  assert.equal(normalizeRegion('ХМАО-Югра'), '86');
  assert.equal(normalizeRegion('196'), '66');
  assert.equal(normalizeRegion('Московская'), null);
  assert.equal(hasFreightOkved('52.29, 49.41.2'), true);
  assert.equal(hasFreightOkved('49.410'), false);
});

test('Машина: шаланда/тент-верх, длины 6/12/13,6, тоннаж, госномер', () => {
  const ok = validateVehicle({ body_type: 'shalanda', length_m: '13,6', capacity_t: '20', has_koniki: true, reg_number: 'a123bc 196' });
  assert.equal(ok.ok, true);
  assert.equal(ok.vehicle.length_m, 13.6);
  assert.equal(ok.vehicle.reg_number, 'А123ВС196');
  assert.equal(validateVehicle({ body_type: 'tent', length_m: 12, capacity_t: 10 }).ok, false);
  assert.equal(validateVehicle({ body_type: 'tent_top', length_m: 10, capacity_t: 10 }).ok, false);
  assert.equal(validateVehicle({ body_type: 'tent_top', length_m: 6, capacity_t: 10 }).ok, true);
  assert.equal(validateVehicle({ body_type: 'tent_top', length_m: 6, capacity_t: 10.1 }).ok, false);
  assert.equal(validateVehicle({ body_type: 'tent_top', length_m: 6, capacity_t: 0 }).ok, false);
  assert.equal(normalizePlate('Ж123ВС66'), null);
});

test('СТС: проверка файла по сигнатуре', () => {
  assert.equal(sniffStsFile(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])).mime, 'image/jpeg');
  assert.equal(sniffStsFile(Buffer.from('%PDF-1.7')).mime, 'application/pdf');
  assert.equal(sniffStsFile(Buffer.from('<html>')).ok, false);
  assert.equal(sniffStsFile(Buffer.alloc(0)).ok, false);
});

test('S3 SigV4: детерминированная подпись', () => {
  const args = { method: 'PUT', endpoint: 'http://127.0.0.1:9000', bucket: 'reisk', key: 'sts/a b.jpg', region: 'ru-central1', accessKey: 'AK', secretKey: 'SK', body: Buffer.from('x'), contentType: 'image/jpeg', now: new Date('2026-12-05T10:00:00Z') };
  const a = signS3(args);
  assert.equal(a.url, 'http://127.0.0.1:9000/reisk/sts/a%20b.jpg');
  assert.match(a.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AK\/20261205\/ru-central1\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  assert.equal(signS3(args).headers.authorization, a.headers.authorization);
});
