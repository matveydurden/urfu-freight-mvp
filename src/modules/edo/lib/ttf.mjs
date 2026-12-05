// Минимальный разбор TrueType: метрики, cmap (формат 4/12), ширины глифов — для встраивания шрифта в PDF.

export function parseTtf(buf) {
  const u16 = (o) => buf.readUInt16BE(o);
  const i16 = (o) => buf.readInt16BE(o);
  const u32 = (o) => buf.readUInt32BE(o);
  const numTables = u16(4);
  const tables = {};
  for (let i = 0; i < numTables; i += 1) {
    const o = 12 + i * 16;
    tables[buf.toString('latin1', o, o + 4)] = { offset: u32(o + 8), length: u32(o + 12) };
  }
  for (const t of ['head', 'hhea', 'hmtx', 'cmap', 'maxp']) if (!tables[t]) throw new Error(`TTF: нет таблицы ${t}`);

  const head = tables.head.offset;
  const unitsPerEm = u16(head + 18);
  const bbox = [i16(head + 36), i16(head + 38), i16(head + 40), i16(head + 42)];
  const hhea = tables.hhea.offset;
  const ascent = i16(hhea + 4);
  const descent = i16(hhea + 6);
  const numHMetrics = u16(hhea + 34);
  const numGlyphs = u16(tables.maxp.offset + 4);

  const advances = new Uint16Array(numGlyphs);
  const hmtx = tables.hmtx.offset;
  let last = 0;
  for (let g = 0; g < numGlyphs; g += 1) {
    if (g < numHMetrics) last = u16(hmtx + g * 4);
    advances[g] = last;
  }

  let capHeight = Math.round(ascent * 0.7);
  if (tables['OS/2']) {
    const os2 = tables['OS/2'].offset;
    if (u16(os2) >= 2 && tables['OS/2'].length >= 90) capHeight = i16(os2 + 88);
  }
  let italicAngle = 0;
  if (tables.post) italicAngle = buf.readInt32BE(tables.post.offset + 4) / 65536;

  // cmap: предпочитаем (3,10) формат 12, затем (3,1) формат 4
  const cmapOff = tables.cmap.offset;
  const nSub = u16(cmapOff + 2);
  let sub4 = null;
  let sub12 = null;
  for (let i = 0; i < nSub; i += 1) {
    const pid = u16(cmapOff + 4 + i * 8);
    const eid = u16(cmapOff + 6 + i * 8);
    const off = cmapOff + u32(cmapOff + 8 + i * 8);
    const fmt = u16(off);
    if (fmt === 12 && pid === 3 && eid === 10) sub12 = off;
    if (fmt === 4 && pid === 3 && (eid === 1 || eid === 0)) sub4 = sub4 ?? off;
    if (fmt === 4 && pid === 0) sub4 = sub4 ?? off;
  }
  const cache = new Map();
  function glyphOf(cp) {
    if (cache.has(cp)) return cache.get(cp);
    let gid = 0;
    if (sub12 !== null) {
      const nGroups = u32(sub12 + 12);
      for (let i = 0; i < nGroups; i += 1) {
        const o = sub12 + 16 + i * 12;
        const s = u32(o);
        const e = u32(o + 4);
        if (cp >= s && cp <= e) { gid = u32(o + 8) + (cp - s); break; }
      }
    } else if (sub4 !== null && cp <= 0xffff) {
      const segX2 = u16(sub4 + 6);
      const ends = sub4 + 14;
      const starts = ends + segX2 + 2;
      const deltas = starts + segX2;
      const ranges = deltas + segX2;
      for (let i = 0; i < segX2; i += 2) {
        const end = u16(ends + i);
        if (cp > end) continue;
        const start = u16(starts + i);
        if (cp < start) break;
        const delta = u16(deltas + i);
        const ro = u16(ranges + i);
        if (ro === 0) gid = (cp + delta) & 0xffff;
        else {
          const g = u16(ranges + i + ro + (cp - start) * 2);
          gid = g === 0 ? 0 : (g + delta) & 0xffff;
        }
        break;
      }
    }
    cache.set(cp, gid);
    return gid;
  }

  return {
    unitsPerEm,
    bbox,
    ascent,
    descent,
    capHeight,
    italicAngle,
    numGlyphs,
    glyphOf,
    /** ширина глифа в единицах PDF (1/1000 кегля) */
    width: (gid) => Math.round((advances[gid] * 1000) / unitsPerEm),
    scale: (v) => Math.round((v * 1000) / unitsPerEm),
  };
}
