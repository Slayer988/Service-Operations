'use strict';
// 1.29.1: a small TrueType reader for the PDF writer. Reads what a PDF needs (glyph ids, advance widths, metrics) and writes a subset
// of the font holding only the glyphs a document uses (glyph ids are kept, so the PDF can address glyphs directly with Identity-H).
const fs = require('fs');

function parse(buf) {
  const n = buf.readUInt16BE(4); const tables = {};
  for (let i = 0; i < n; i++) {
    const o = 12 + i * 16;
    tables[buf.toString('latin1', o, o + 4)] = { off: buf.readUInt32BE(o + 8), len: buf.readUInt32BE(o + 12) };
  }
  for (const t of ['head', 'hhea', 'maxp', 'hmtx', 'loca', 'glyf', 'cmap']) if (!tables[t]) throw new Error(`font has no ${t} table (TrueType outlines are needed)`);
  const T = (t) => buf.subarray(tables[t].off, tables[t].off + tables[t].len);
  const head = T('head'); const hhea = T('hhea'); const maxp = T('maxp');
  const upm = head.readUInt16BE(18); const locLong = head.readInt16BE(50) === 1; const numGlyphs = maxp.readUInt16BE(4);
  const bbox = [head.readInt16BE(36), head.readInt16BE(38), head.readInt16BE(40), head.readInt16BE(42)];
  const numH = hhea.readUInt16BE(34); const hmtx = T('hmtx'); const adv = new Uint16Array(numGlyphs);
  for (let g = 0; g < numGlyphs; g++) adv[g] = hmtx.readUInt16BE(Math.min(g, numH - 1) * 4);
  const loca = T('loca'); const locaAt = (g) => (locLong ? loca.readUInt32BE(g * 4) : loca.readUInt16BE(g * 2) * 2);
  // cmap: Unicode format 12 if there is one, else format 4
  const cmap = T('cmap'); const map = new Map(); let best = null;
  for (let i = 0, k = cmap.readUInt16BE(2); i < k; i++) {
    const pid = cmap.readUInt16BE(4 + i * 8); const eid = cmap.readUInt16BE(6 + i * 8); const off = cmap.readUInt32BE(8 + i * 8); const fmt = cmap.readUInt16BE(off);
    if ((pid === 3 && (eid === 1 || eid === 10)) || pid === 0) { if (fmt === 12) best = { off, fmt }; else if (fmt === 4 && (!best || best.fmt !== 12)) best = { off, fmt }; }
  }
  if (!best) throw new Error('font has no Unicode cmap');
  if (best.fmt === 4) {
    const o = best.off; const segs = cmap.readUInt16BE(o + 6) / 2; const ends = o + 14; const starts = ends + segs * 2 + 2; const deltas = starts + segs * 2; const ranges = deltas + segs * 2;
    for (let s = 0; s < segs; s++) {
      const end = cmap.readUInt16BE(ends + s * 2); const start = cmap.readUInt16BE(starts + s * 2); const delta = cmap.readInt16BE(deltas + s * 2); const ro = cmap.readUInt16BE(ranges + s * 2);
      for (let c = start; c <= end && c !== 0xffff; c++) {
        let g;
        if (!ro) g = (c + delta) & 0xffff;
        else { g = cmap.readUInt16BE(ranges + s * 2 + ro + (c - start) * 2); if (g) g = (g + delta) & 0xffff; }
        if (g) map.set(c, g);
      }
    }
  } else {
    const o = best.off; const groups = cmap.readUInt32BE(o + 12);
    for (let i = 0; i < groups; i++) {
      const s = cmap.readUInt32BE(o + 16 + i * 12); const e = cmap.readUInt32BE(o + 20 + i * 12); const g0 = cmap.readUInt32BE(o + 24 + i * 12);
      for (let c = s; c <= e; c++) map.set(c, g0 + c - s);
    }
  }
  let ascent = hhea.readInt16BE(4); let descent = hhea.readInt16BE(6); let capHeight = Math.round(ascent * 0.7);
  if (tables['OS/2']) { const os2 = T('OS/2'); ascent = os2.readInt16BE(68); descent = os2.readInt16BE(70); if (os2.readUInt16BE(0) >= 2) capHeight = os2.readInt16BE(88); }
  const s1000 = (v) => Math.round((v * 1000) / upm);
  return {
    buf, tables, T, upm, numGlyphs, map, adv, locaAt,
    metrics: { bbox: bbox.map(s1000), ascent: s1000(ascent), descent: s1000(descent), capHeight: s1000(capHeight) },
    glyph(cp) { return map.get(cp) || 0; },
    width1000(g) { return (adv[g] * 1000) / upm; },
  };
}

const cache = new Map();
function load(path) { if (!cache.has(path)) cache.set(path, parse(fs.readFileSync(path))); return cache.get(path); }

/** A TrueType file holding only the glyphs in `used` (plus .notdef and the parts of composite glyphs); glyph ids are unchanged. */
function subset(font, used) {
  const keep = new Set([0, ...used]); const glyf = font.T('glyf');
  const stack = [...keep];
  while (stack.length) {   // composite glyphs draw other glyphs: keep those too
    const g = stack.pop(); const a = font.locaAt(g); const b = font.locaAt(g + 1);
    if (b - a < 10 || glyf.readInt16BE(a) >= 0) continue;
    let p = a + 10;
    for (;;) {
      const flags = glyf.readUInt16BE(p); const comp = glyf.readUInt16BE(p + 2);
      if (!keep.has(comp)) { keep.add(comp); stack.push(comp); }
      p += 4 + (flags & 1 ? 4 : 2) + (flags & 8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
      if (!(flags & 0x20)) break;
    }
  }
  const parts = []; const loca = Buffer.alloc((font.numGlyphs + 1) * 4); let off = 0;
  for (let g = 0; g < font.numGlyphs; g++) {
    loca.writeUInt32BE(off, g * 4);
    if (keep.has(g)) { const a = font.locaAt(g); const b = font.locaAt(g + 1); let piece = glyf.subarray(a, b); if (piece.length % 4) piece = Buffer.concat([piece, Buffer.alloc(4 - (piece.length % 4))]); parts.push(piece); off += piece.length; }
  }
  loca.writeUInt32BE(off, font.numGlyphs * 4);
  const head = Buffer.from(font.T('head')); head.writeUInt32BE(0, 8); head.writeInt16BE(1, 50);
  const out = { head, hhea: font.T('hhea'), maxp: font.T('maxp'), hmtx: font.T('hmtx'), loca, glyf: Buffer.concat(parts) };
  for (const t of ['cvt ', 'fpgm', 'prep']) if (font.tables[t]) out[t] = font.T(t);
  const names = Object.keys(out).sort(); const n = names.length;
  let pow = 1; let lg = 0; while (pow * 2 <= n) { pow *= 2; lg += 1; }
  const dir = Buffer.alloc(12 + n * 16); dir.writeUInt32BE(0x00010000, 0); dir.writeUInt16BE(n, 4); dir.writeUInt16BE(pow * 16, 6); dir.writeUInt16BE(lg, 8); dir.writeUInt16BE(n * 16 - pow * 16, 10);
  const sum = (b) => { let s = 0; const p = Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]); for (let i = 0; i < p.length; i += 4) s = (s + p.readUInt32BE(i)) >>> 0; return s; };
  let at = dir.length; const bodies = [];
  names.forEach((t, i) => {
    const b = out[t]; const padded = Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
    dir.write(t, 12 + i * 16, 'latin1'); dir.writeUInt32BE(sum(b), 16 + i * 16); dir.writeUInt32BE(at, 20 + i * 16); dir.writeUInt32BE(b.length, 24 + i * 16);
    bodies.push(padded); at += padded.length;
  });
  const file = Buffer.concat([dir, ...bodies]);
  const hi = 12 + names.indexOf('head') * 16; const headOff = file.readUInt32BE(hi + 8);
  file.writeUInt32BE((0xB1B0AFBA - sum(file)) >>> 0, headOff + 8);
  return file;
}

module.exports = { load, parse, subset };
