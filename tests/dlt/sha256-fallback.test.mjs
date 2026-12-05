// Запасной SHA-256 страницы проверки документа (для http://<IP> без WebCrypto) совпадает с node:crypto.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { sha256Fallback } from '../../public/dlt/sha256.js';

test('sha256Fallback = node:crypto на разных длинах (границы блоков 55/56/64)', () => {
  for (const n of [0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 1000, 65537]) {
    const buf = crypto.randomBytes(n);
    assert.equal(sha256Fallback(new Uint8Array(buf)), crypto.createHash('sha256').update(buf).digest('hex'), `len ${n}`);
  }
  assert.equal(sha256Fallback(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
