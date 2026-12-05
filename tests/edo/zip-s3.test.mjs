// ZIP на чистом Node (сверка с системными unzip/python) и подпись S3 SigV4 (тестовый вектор AWS).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createZip, readZip, crc32, _crc32Table } from '../../src/modules/edo/lib/zip.mjs';
import { signV4, encodeKey, createS3Storage } from '../../src/modules/edo/adapters/storage-s3.mjs';

const has = (bin, args = ['--version']) => { try { execFileSync(bin, args, { stdio: 'pipe' }); return true; } catch { return false; } };

const entries = [
  { name: 'manifest.json', data: JSON.stringify({ a: 1 }) },
  { name: 'documents/etrn-v1.xml', data: '<?xml version="1.0"?><Файл/>'.repeat(50) },
  { name: 'photos/weigh_photo-v1.jpg', data: crypto.randomBytes(4096) }, // несжимаемое → метод store
  { name: 'kyc/выписка.json', data: '{"ok":true}' }, // UTF-8 имя
  { name: 'empty.txt', data: '' },
];

test('CRC-32: zlib.crc32 совпадает с табличной реализацией и эталоном', () => {
  const buf = Buffer.from('123456789');
  assert.equal(crc32(buf), 0xcbf43926);
  assert.equal(_crc32Table(buf), 0xcbf43926);
  const rnd = crypto.randomBytes(10000);
  assert.equal(crc32(rnd), _crc32Table(rnd));
});

test('ZIP: собрать и распаковать своим ридером — содержимое и CRC совпадают', () => {
  const zip = createZip(entries, { date: new Date('2026-12-05T10:00:00Z') });
  const out = readZip(zip);
  assert.deepEqual(out.map((e) => e.name), entries.map((e) => e.name));
  out.forEach((e, i) => assert.ok(e.data.equals(Buffer.from(entries[i].data))));
  assert.equal(out[1].method, 8, 'текст сжат deflate');
  assert.equal(out[2].method, 0, 'случайные байты сохранены без сжатия');
  assert.throws(() => createZip([{ name: '../x', data: 'a' }]));
  assert.throws(() => createZip([{ name: 'a', data: '1' }, { name: 'a', data: '2' }]));
  const broken = Buffer.from(zip);
  broken[105] ^= 0xff; // портим сжатые данные второго файла (заголовок 50 + 30 + имя 21)
  assert.throws(() => readZip(broken));
});

test('ZIP читается системным unzip', { skip: !has('unzip', ['-v']) && 'нет unzip' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edo-zip-'));
  try {
    const file = path.join(dir, 'p.zip');
    fs.writeFileSync(file, createZip(entries));
    const res = execFileSync('unzip', ['-t', file], { encoding: 'utf8' });
    assert.match(res, /No errors detected/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ZIP читается python zipfile (CRC, UTF-8 имена)', { skip: !has('python3') && 'нет python3' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edo-zip-'));
  try {
    const file = path.join(dir, 'p.zip');
    fs.writeFileSync(file, createZip(entries));
    const code = 'import sys,zipfile,json\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps([[i.filename,i.file_size] for i in z.infolist()],ensure_ascii=False))';
    const res = JSON.parse(execFileSync('python3', ['-I', '-c', code, file], { encoding: 'utf8' }));
    assert.deepEqual(res.map((r) => r[0]), entries.map((e) => e.name));
    assert.deepEqual(res.map((r) => r[1]), entries.map((e) => Buffer.byteLength(e.data)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('S3 SigV4: тестовый вектор AWS (GET Object с Range)', () => {
  const s = signV4({
    method: 'GET',
    host: 'examplebucket.s3.amazonaws.com',
    path: '/test.txt',
    headers: { range: 'bytes=0-9' },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    accessKey: 'AKIAIOSFODNN7EXAMPLE',
    secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    date: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(s.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  assert.match(s.authorization, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date/);
  assert.equal(encodeKey('order/1/фото (1).jpg'), 'order/1/%D1%84%D0%BE%D1%82%D0%BE%20%281%29.jpg');
});

test('S3-адаптер: PUT/GET через подписанные запросы (fetch-заглушка)', async () => {
  const calls = [];
  const store = new Map();
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const u = new URL(url);
    if (init.method === 'PUT') { store.set(u.pathname, Buffer.from(init.body)); return new Response(null, { status: 200, headers: { etag: '"x"' } }); }
    if (init.method === 'GET') return store.has(u.pathname) ? new Response(store.get(u.pathname)) : new Response('', { status: 404 });
    return new Response('', { status: 405 });
  };
  const s3 = createS3Storage({ endpoint: 'https://storage.yandexcloud.net', bucket: 'rk-docs', accessKey: 'AK', secretKey: 'SK', fetchImpl });
  const put = await s3.putObject({ key: 'order/1/etrn-v1.xml', body: Buffer.from('<x/>'), contentType: 'application/xml' });
  assert.equal(put.sha256, crypto.createHash('sha256').update('<x/>').digest('hex'));
  assert.equal(calls[0].url, 'https://storage.yandexcloud.net/rk-docs/order/1/etrn-v1.xml');
  assert.match(calls[0].init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/ru-central1\/s3\/aws4_request/);
  assert.equal((await s3.getObject('order/1/etrn-v1.xml')).body.toString(), '<x/>');
  await assert.rejects(s3.getObject('nope'), (e) => e.statusCode === 404);
});
