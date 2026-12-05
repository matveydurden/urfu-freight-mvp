// Минимальный генератор PDF 1.7 на чистом Node (без внешних пакетов).
// Шрифт Liberation Sans (SIL OFL) встраивается целиком как CIDFontType2 / Identity-H с ToUnicode —
// кириллица отображается и копируется/ищется. Вывод детерминирован: одинаковые данные → одинаковые байты
// (дата создания и /ID берутся из данных, а не из часов), поэтому SHA-256 документа воспроизводим.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseTtf } from './ttf.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FONT_PATH = process.env.EDO_PDF_FONT || path.join(HERE, '..', 'assets', 'fonts', 'LiberationSans-Regular.ttf');

let FONT = null;
function font() {
  if (!FONT) {
    const raw = fs.readFileSync(FONT_PATH);
    FONT = { raw, ttf: parseTtf(raw), packed: zlib.deflateSync(raw, { level: 9 }) };
  }
  return FONT;
}

export const A4 = { w: 595.28, h: 841.89 };

const num = (v) => {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
};

function pdfString(s) {
  return `(${String(s).replace(/[\\()]/g, (c) => `\\${c}`).replace(/[^\x20-\x7e]/g, '?')})`;
}

/** Текст -> UTF-16BE hex для /Title в Info */
function pdfTextString(s) {
  const b = Buffer.from(`﻿${s}`, 'utf16le');
  for (let i = 0; i < b.length; i += 2) { const t = b[i]; b[i] = b[i + 1]; b[i + 1] = t; }
  return `<${b.toString('hex').toUpperCase()}>`;
}

function pdfDate(d) {
  const x = d instanceof Date ? d : new Date(d);
  const p = (n) => String(n).padStart(2, '0');
  return `(D:${x.getUTCFullYear()}${p(x.getUTCMonth() + 1)}${p(x.getUTCDate())}${p(x.getUTCHours())}${p(x.getUTCMinutes())}${p(x.getUTCSeconds())}Z)`;
}

function hexColor(c) {
  const h = c.replace('#', '');
  return [0, 2, 4].map((i) => num(parseInt(h.slice(i, i + 2), 16) / 255)).join(' ');
}

/** Низкоуровневый документ: страницы с content-операторами, один встроенный шрифт. */
export class PdfDoc {
  constructor({ title = 'Документ', author = 'РейсКонтроль', subject = '', creationDate = new Date(0), keywords = '' } = {}) {
    this.info = { title, author, subject, creationDate, keywords };
    this.pages = [];
    this.used = new Map(); // gid -> codepoint
    this.f = font();
  }

  addPage() {
    const p = { ops: [] };
    this.pages.push(p);
    return p;
  }

  encode(str) {
    const { ttf } = this.f;
    let hex = '';
    for (const ch of String(str)) {
      const cp = ch.codePointAt(0);
      const gid = ttf.glyphOf(cp);
      if (!this.used.has(gid)) this.used.set(gid, cp);
      hex += gid.toString(16).padStart(4, '0');
    }
    return `<${hex}>`;
  }

  /** ширина строки в пунктах */
  measure(str, size) {
    const { ttf } = this.f;
    let w = 0;
    for (const ch of String(str)) w += ttf.width(ttf.glyphOf(ch.codePointAt(0)));
    return (w * size) / 1000;
  }

  /** Есть ли глиф для символа (иначе подставляем замену) */
  hasGlyph(ch) {
    return this.f.ttf.glyphOf(ch.codePointAt(0)) !== 0;
  }

  text(page, x, y, str, { size = 10, color = '#0f1a2b', bold = false } = {}) {
    const c = hexColor(color);
    const style = bold ? `2 Tr ${num(size * 0.035)} w ${c} RG ` : '0 Tr ';
    page.ops.push(`BT /F1 ${num(size)} Tf ${style}${c} rg 1 0 0 1 ${num(x)} ${num(y)} Tm ${this.encode(str)} Tj ET`);
  }

  line(page, x1, y1, x2, y2, { width = 0.5, color = '#9aa4b2' } = {}) {
    page.ops.push(`${num(width)} w ${hexColor(color)} RG ${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S`);
  }

  rect(page, x, y, w, h, { fill = null, stroke = null, width = 0.5 } = {}) {
    let op = '';
    if (fill) op += `${hexColor(fill)} rg `;
    if (stroke) op += `${num(width)} w ${hexColor(stroke)} RG `;
    op += `${num(x)} ${num(y)} ${num(w)} ${num(h)} re ${fill && stroke ? 'B' : fill ? 'f' : 'S'}`;
    page.ops.push(op);
  }

  toBuffer() {
    const { ttf, raw, packed } = this.f;
    const objs = []; // index = номер объекта - 1
    const add = (body) => { objs.push(body); return objs.length; };
    const stream = (dict, data, compress = true) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1');
      const z = compress ? zlib.deflateSync(buf, { level: 9 }) : buf;
      return { dict: `${dict}${compress ? ' /Filter /FlateDecode' : ''} /Length ${z.length}`, data: z };
    };

    const catalogId = add(null);
    const pagesId = add(null);
    const fontFileId = add({ dict: `<< /Length1 ${raw.length} /Filter /FlateDecode /Length ${packed.length}`, data: packed });
    const descId = add(`<< /Type /FontDescriptor /FontName /LiberationSans /Flags 32 /FontBBox [${ttf.bbox.map(ttf.scale).join(' ')}] /ItalicAngle ${ttf.italicAngle} /Ascent ${ttf.scale(ttf.ascent)} /Descent ${ttf.scale(ttf.descent)} /CapHeight ${ttf.scale(ttf.capHeight)} /StemV 80 /FontFile2 ${fontFileId} 0 R >>`);
    const gids = [...this.used.keys()].sort((a, b) => a - b);
    const w = gids.map((g) => `${g} [${ttf.width(g)}]`).join(' ');
    const cidId = add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /LiberationSans /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descId} 0 R /DW 1000 /W [${w}] /CIDToGIDMap /Identity >>`);
    let bf = '';
    for (let i = 0; i < gids.length; i += 100) {
      const chunk = gids.slice(i, i + 100);
      bf += `${chunk.length} beginbfchar\n${chunk.map((g) => {
        const u = Buffer.from(String.fromCodePoint(this.used.get(g)), 'utf16le');
        for (let k = 0; k < u.length; k += 2) { const t = u[k]; u[k] = u[k + 1]; u[k + 1] = t; }
        return `<${g.toString(16).padStart(4, '0')}> <${u.toString('hex')}>`;
      }).join('\n')}\nendbfchar\n`;
    }
    const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${bf}endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`;
    const toUniId = add(stream('<<', cmap));
    const fontId = add(`<< /Type /Font /Subtype /Type0 /BaseFont /LiberationSans /Encoding /Identity-H /DescendantFonts [${cidId} 0 R] /ToUnicode ${toUniId} 0 R >>`);

    const pageIds = [];
    for (const p of this.pages) {
      const contentId = add(stream('<<', p.ops.join('\n')));
      const pageId = add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${num(A4.w)} ${num(A4.h)}] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`);
      pageIds.push(pageId);
    }
    objs[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R /Lang (ru-RU) >>`;
    objs[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((i) => `${i} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
    const { title, author, subject, creationDate, keywords } = this.info;
    const infoId = add(`<< /Title ${pdfTextString(title)} /Author ${pdfTextString(author)} /Subject ${pdfTextString(subject)} /Keywords ${pdfTextString(keywords)} /Producer ${pdfString('ReysKontrol EDO pdf.mjs')} /CreationDate ${pdfDate(creationDate)} /ModDate ${pdfDate(creationDate)} >>`);

    const chunks = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
    let offset = chunks[0].length;
    const offsets = [];
    const hash = crypto.createHash('sha256');
    objs.forEach((o, i) => {
      offsets.push(offset);
      let b;
      if (typeof o === 'string') b = Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, 'latin1');
      else b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n${o.dict} >>\nstream\n`, 'latin1'), o.data, Buffer.from('\nendstream\nendobj\n', 'latin1')]);
      hash.update(b);
      chunks.push(b);
      offset += b.length;
    });
    const id = hash.digest('hex').slice(0, 32);
    let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) xref += `${String(o).padStart(10, '0')} 00000 n \n`;
    xref += `trailer\n<< /Size ${objs.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R /ID [<${id}> <${id}>] >>\nstartxref\n${offset}\n%%EOF\n`;
    chunks.push(Buffer.from(xref, 'latin1'));
    return Buffer.concat(chunks);
  }
}

/**
 * Поточная вёрстка поверх PdfDoc: курсор сверху вниз, перенос строк по ширине, таблицы, автостраницы,
 * колонтитул «стр. N из M».
 */
export class PdfLayout {
  constructor(meta = {}, { margin = 42, footer = '' } = {}) {
    this.pdf = new PdfDoc(meta);
    this.m = margin;
    this.footer = footer;
    this.width = A4.w - margin * 2;
    this.newPage();
  }

  newPage() {
    this.page = this.pdf.addPage();
    this.y = A4.h - this.m;
  }

  ensure(h) {
    if (this.y - h < this.m + 24) this.newPage();
  }

  space(h = 6) { this.y -= h; }

  clean(str) {
    return String(str ?? '').replace(/\s+/g, ' ').trim().replace(/./gu, (ch) => {
      if (this.pdf.hasGlyph(ch)) return ch;
      return { '₽': 'руб.', '−': '-', ' ': ' ' }[ch] ?? '?';
    });
  }

  wrap(str, size, width) {
    const words = this.clean(str).split(' ');
    const lines = [];
    let cur = '';
    for (const w of words) {
      const t = cur ? `${cur} ${w}` : w;
      if (this.pdf.measure(t, size) <= width || !cur) {
        if (!cur && this.pdf.measure(w, size) > width) {
          // слово длиннее строки (хэш, ИдФайл) — режем посимвольно
          let part = '';
          for (const ch of w) {
            if (this.pdf.measure(part + ch, size) > width && part) { lines.push(part); part = ''; }
            part += ch;
          }
          cur = part;
        } else cur = t;
      } else {
        lines.push(cur);
        cur = w;
      }
    }
    if (cur) lines.push(cur);
    return lines.length ? lines : [''];
  }

  text(str, { size = 10, bold = false, color = '#0f1a2b', align = 'left', x = this.m, width = this.width, gap = 1.35 } = {}) {
    const lines = this.wrap(str, size, width);
    for (const ln of lines) {
      this.ensure(size * gap);
      this.y -= size * gap;
      let tx = x;
      const lw = this.pdf.measure(ln, size);
      if (align === 'right') tx = x + width - lw;
      if (align === 'center') tx = x + (width - lw) / 2;
      this.pdf.text(this.page, tx, this.y + size * 0.25, ln, { size, bold, color });
    }
  }

  title(str, sub) {
    this.pdf.rect(this.page, this.m, this.y - 4, 36, 4, { fill: '#ff5a1f' });
    this.space(10);
    this.text(str, { size: 16, bold: true });
    if (sub) this.text(sub, { size: 9.5, color: '#4b5768' });
    this.space(6);
  }

  section(str) {
    this.space(8);
    this.ensure(30);
    this.text(str.toUpperCase(), { size: 8.5, bold: true, color: '#ff5a1f' });
    this.pdf.line(this.page, this.m, this.y - 2, this.m + this.width, this.y - 2, { color: '#d5dbe3' });
    this.space(6);
  }

  /** пары «подпись: значение» в две колонки */
  kv(pairs, { labelWidth = 150, size = 9.5 } = {}) {
    for (const [k, v] of pairs) {
      if (v === undefined || v === null || v === '') continue;
      const vl = this.wrap(String(v), size, this.width - labelWidth);
      const kl = this.wrap(k, size - 0.5, labelWidth - 8);
      const h = Math.max(vl.length, kl.length) * size * 1.35;
      this.ensure(h);
      const top = this.y;
      kl.forEach((ln, i) => this.pdf.text(this.page, this.m, top - (i + 1) * size * 1.35 + size * 0.25, ln, { size: size - 0.5, color: '#5b6776' }));
      vl.forEach((ln, i) => this.pdf.text(this.page, this.m + labelWidth, top - (i + 1) * size * 1.35 + size * 0.25, ln, { size }));
      this.y = top - h - 1.5;
    }
  }

  /**
   * Таблица: columns [{title, width (доля), align}], rows — массивы строк.
   */
  table(columns, rows, { size = 8.5, header = true, totals = null } = {}) {
    const pad = 3;
    const total = columns.reduce((s, c) => s + c.width, 0);
    const widths = columns.map((c) => (c.width / total) * this.width);
    const drawRow = (cells, { fill = null, bold = false } = {}) => {
      const wrapped = cells.map((c, i) => this.wrap(String(c ?? ''), size, widths[i] - pad * 2));
      const h = Math.max(...wrapped.map((w) => w.length)) * size * 1.3 + pad * 2;
      this.ensure(h);
      const top = this.y;
      if (fill) this.pdf.rect(this.page, this.m, top - h, this.width, h, { fill });
      let x = this.m;
      wrapped.forEach((lines, i) => {
        lines.forEach((ln, j) => {
          const lw = this.pdf.measure(ln, size);
          const al = columns[i].align || 'left';
          const tx = al === 'right' ? x + widths[i] - pad - lw : al === 'center' ? x + (widths[i] - lw) / 2 : x + pad;
          this.pdf.text(this.page, tx, top - pad - (j + 1) * size * 1.3 + size * 0.3, ln, { size, bold });
        });
        x += widths[i];
      });
      this.pdf.line(this.page, this.m, top - h, this.m + this.width, top - h, { color: '#c7ced8' });
      this.y = top - h;
    };
    if (header) drawRow(columns.map((c) => c.title), { fill: '#eef1f5', bold: true });
    rows.forEach((r) => drawRow(r));
    if (totals) drawRow(totals, { bold: true });
  }

  /** Блок подписей сторон: [{label, name, status}] — подпись слева, наименование и линия, статус под линией */
  signatures(items) {
    this.section('Подписи');
    const colW = (this.width - 20) / 2;
    for (let i = 0; i < items.length; i += 2) {
      this.ensure(56);
      const top = this.y;
      items.slice(i, i + 2).forEach((it, j) => {
        const x = this.m + j * (colW + 20);
        const label = this.wrap(it.label, 8, colW)[0];
        const name = this.wrap(it.name || '', 9.5, colW)[0];
        const status = this.wrap(it.status || 'Подписывается УКЭП в системе ЭДО', 7, colW)[0];
        this.pdf.text(this.page, x, top - 10, label, { size: 8, color: '#5b6776' });
        this.pdf.text(this.page, x, top - 26, name, { size: 9.5 });
        this.pdf.line(this.page, x, top - 31, x + colW, top - 31, { color: '#9aa4b2' });
        this.pdf.text(this.page, x, top - 41, status, { size: 7, color: '#7a8594' });
      });
      this.y = top - 52;
    }
  }

  toBuffer() {
    const n = this.pdf.pages.length;
    this.pdf.pages.forEach((p, i) => {
      const y = this.m - 8;
      this.pdf.line(p, this.m, y + 10, this.m + this.width, y + 10, { color: '#e1e5eb' });
      const left = this.clean(this.footer);
      this.pdf.text(p, this.m, y, left, { size: 7, color: '#7a8594' });
      const right = `стр. ${i + 1} из ${n}`;
      this.pdf.text(p, this.m + this.width - this.pdf.measure(right, 7), y, right, { size: 7, color: '#7a8594' });
    });
    return this.pdf.toBuffer();
  }
}
