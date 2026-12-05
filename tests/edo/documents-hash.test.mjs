// Генерация документов: детерминированный SHA-256, корректность PDF (xref, шрифт, кириллица), XML ЭТрН.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDocData, renderDocument } from '../../src/modules/edo/lib/documents.mjs';
import { buildTitleXml } from '../../src/modules/edo/lib/etrn-xml.mjs';
import { sha256Hex } from '../../src/modules/edo/lib/util.mjs';
import { demoFixtures } from '../../src/modules/edo/sources.mjs';

const f = demoFixtures();
const src = { order: f.order, customer: f.customer, carrier: f.carrierVat, platform: f.platform, vehicle: f.vehicle, driver: f.driver };
const at = new Date('2026-12-05T08:00:00.000Z');

function hasGs() {
  try { execFileSync('gs', ['--version'], { stdio: 'pipe' }); return true; } catch { return false; }
}

function pdfText(buf) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edo-pdf-'));
  const file = path.join(dir, 'd.pdf');
  fs.writeFileSync(file, buf);
  try {
    return execFileSync('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=txtwrite', '-sOutputFile=-', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('одинаковые данные → одинаковые байты и SHA-256; иные данные → иной хэш', () => {
  for (const kind of ['contract', 'etrn', 'upd', 'invoice', 'agent_report']) {
    const a = renderDocument(kind, buildDocData(src, { issuedAt: at }), { guidSeed: 'abc' });
    const b = renderDocument(kind, buildDocData(src, { issuedAt: at }), { guidSeed: 'abc' });
    assert.equal(sha256Hex(a.main.data), sha256Hex(b.main.data), `${kind}: детерминизм`);
    const c = renderDocument(kind, buildDocData({ ...src, order: { ...src.order, cargo_weight_t: 15 } }, { issuedAt: new Date(at.getTime() + 60e3) }), { guidSeed: 'abc' });
    assert.notEqual(sha256Hex(a.main.data), sha256Hex(c.main.data), `${kind}: изменение данных меняет хэш`);
  }
});

test('PDF структурно корректен: заголовок, xref по смещениям, встроенный шрифт с ToUnicode', () => {
  const pdf = renderDocument('upd', buildDocData(src, { issuedAt: at })).main.data;
  const s = pdf.toString('latin1');
  assert.ok(s.startsWith('%PDF-1.7'));
  assert.ok(s.trimEnd().endsWith('%%EOF'));
  const startxref = Number(s.match(/startxref\n(\d+)\n%%EOF/)[1]);
  assert.equal(s.slice(startxref, startxref + 4), 'xref');
  const count = Number(s.slice(startxref).match(/xref\n0 (\d+)/)[1]);
  const offsets = [...s.slice(startxref).matchAll(/(\d{10}) 00000 n/g)].map((m) => Number(m[1]));
  assert.equal(offsets.length, count - 1);
  offsets.forEach((o, i) => assert.ok(s.startsWith(`${i + 1} 0 obj`, o), `смещение объекта ${i + 1}`));
  assert.match(s, /\/Subtype \/CIDFontType2/);
  assert.match(s, /\/ToUnicode \d+ 0 R/);
  assert.match(s, /\/FontFile2 \d+ 0 R/);
});

test('PDF: кириллица извлекается как текст (ghostscript, если установлен)', { skip: !hasGs() && 'нет ghostscript' }, () => {
  const d = buildDocData(src, { issuedAt: at });
  const text = pdfText(renderDocument('upd', d).main.data);
  assert.match(text, /Универсальный передаточный документ № РК-1001/);
  assert.match(text, /Сорок шесть тысяч пятьсот рублей 00 копеек/);
  assert.match(text, /22%/);
  const etrnText = pdfText(renderDocument('etrn', d, { guidSeed: 'x' }).extra[0].data);
  assert.match(etrnText, /Транспортная накладная/);
  assert.match(etrnText, /Т2/);
});

test('XML ЭТрН: структура, экранирование, ссылки титулов на хэш Т1', () => {
  const d = buildDocData({ ...src, customer: { ...src.customer, name: 'ООО «Тест & <Ко>»' } }, { issuedAt: at });
  const out = renderDocument('etrn', d, { guidSeed: 'deadbeef' });
  const xml = out.main.data.toString('utf8');
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.match(xml, /<Файл ИдФайл="ON_TRNACLGROT_2BM-6670000033_2BM-6658000011_20261205_deadbeef-0000-/);
  assert.match(xml, /<Документ Титул="Т1"/);
  assert.match(xml, /НаимОрг="ООО «Тест &amp; &lt;Ко&gt;»"/);
  assert.match(xml, /МассаБрутто="19.8"/);
  assert.match(xml, /РегНомер="А001АА 196"/);
  assert.match(xml, /Водитель ФИО="Кузнецов А\. П\."/, 'в XML — инициалы водителя');
  assert.equal(out.meta.file_id.startsWith('ON_TRNACLGROT_'), true);
  const t2 = buildTitleXml(d, { step: 'T2', baseFileId: out.meta.file_id, baseSha256: sha256Hex(out.main.data), payload: { at, weight_t: 19.7 }, signer: { roleLabel: 'Т2', inn: '1' } });
  assert.match(t2.xml, new RegExp(`ХэшТН="${sha256Hex(out.main.data)}"`));
  assert.match(t2.xml, /МассаФакт="19.7"/);
  assert.throws(() => buildTitleXml(d, { step: 'T9', baseFileId: 'x', baseSha256: 'y' }));
});
