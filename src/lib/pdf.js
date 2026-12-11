'use strict';
// Minimal PDF report writer: A4, headings, paragraphs, key/value blocks and tables that wrap and paginate. No dependencies.
// 1.29.1: the house typefaces are embedded (lib/fonts.js): Montserrat for the title bar and headings, Segoe UI (or its stand-in Selawik)
// for the text; only the letters a document uses are embedded. A character the font does not have prints as "?".
const zlib = require('zlib');
const ttf = require('./ttf');
const fontsLib = require('./fonts');

let FONTS = null; // the fonts of the document being written (set by document())
const MAP = { '→': '->', '≤': '<=', '≥': '>=', '\u00a0': ' ', '\u202f': ' ', '\u2009': ' ', '\u00ad': '' };
function clean(s) {
  return String(s === null || s === undefined ? '' : s).replace(/[→≤≥\u00a0\u202f\u2009\u00ad]/g, (c) => MAP[c])
    .replace(/[\r\t]/g, ' ').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '');
}
const fontOf = (style) => { const F = FONTS || fontsLib.pdfFonts(); return style === 'h' ? F.heading : style === true || style === 'b' ? F.bold : F.body; };
const width = (s, size, style) => { const f = fontOf(style).font; let t = 0; for (const ch of s) t += f.width1000(f.glyph(ch.codePointAt(0)) || f.glyph(63)); return (t / 1000) * size; };

function wrap(text, maxW, size, bold) {
  const lines = [];
  for (const para of clean(text).split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      let w = word;
      const trial = line ? `${line} ${w}` : w;
      if (width(trial, size, bold) <= maxW) { line = trial; continue; }
      if (line) { lines.push(line); line = ''; }
      while (width(w, size, bold) > maxW && w.length > 1) { // break a very long word
        let k = w.length - 1; while (k > 1 && width(w.slice(0, k), size, bold) > maxW) k -= 1;
        lines.push(w.slice(0, k)); w = w.slice(k);
      }
      line = w;
    }
    lines.push(line);
  }
  return lines;
}


/**
 * opts: { title, subtitle?, appName?, landscape?: true, palette?: (lib/doc_theme.js; the person's theme), blocks: [...] }
 * opts.footer: text for the page footer instead of "generated <time>".
 * block: { type:'heading', text } | { type:'p', text } | { type:'kv', rows:[[label, value]] }
 *      | { type:'pair', left:{title, lines:[]}, right:{title, lines:[]} } | { type:'totals', rows:[[label, value, bold?]] }
 *      | { type:'table', columns:[{header,key,weight?,align?:'right'}], rows:[{...}], empty?: text } | { type:'space', h }
 */
function document(opts) {
  FONTS = fontsLib.pdfFonts();
  const used = { F1: new Map(), F2: new Map(), F3: new Map() }; // glyph id -> the text it stands for, per font (for the subset and copy and paste)
  const hex = (s, style) => {
    const key = style === 'h' ? 'F3' : style ? 'F2' : 'F1'; const f = fontOf(style).font; let out = '';
    for (const ch of s) { const cp = ch.codePointAt(0); let g = f.glyph(cp); let t = ch; if (!g) { g = f.glyph(63); t = '?'; } used[key].set(g, t); out += g.toString(16).padStart(4, '0'); }
    return `<${out}>`;
  };
  // colours from the palette of the person's theme (lib/doc_theme.js); green when none is given
  const pal = opts.palette || require('./doc_theme').PALETTES.green; const rgb = require('./doc_theme').pdfRgb;
  const GREEN = rgb(pal.bar); const HEAD = rgb(pal.head); const RULE = rgb(pal.rule); const DARK = rgb(pal.dark); const LIGHT = rgb(pal.light); const GREY = rgb(pal.grey);
  const landscape = opts.landscape !== false;
  const PW = landscape ? 841.89 : 595.28; const PH = landscape ? 595.28 : 841.89; const M = 40;
  const pages = []; let ops = []; let y = 0;
  // company branding (services/branding.js): a white band above the title bar on every page with the logo alone, or the company name when there is no logo
  const brand = opts.brand && (opts.brand.image || opts.brand.name) ? opts.brand : null;
  const band = brand ? (brand.image ? 76 : 48) : 0;   // 1.29.1: room for the logo at a readable size
  const top = PH - 52 - band;
  let logo = null;
  if (brand && brand.image) {
    const maxH = 58; const maxW = 260; const k = Math.min(maxH / brand.image.height, maxW / brand.image.width);
    logo = { w: brand.image.width * k, h: brand.image.height * k };
  }
  function newPage() {
    ops = []; y = top;
    if (brand) {
      let x = M;
      if (logo) {
        const ly = PH - 8 - band / 2 - logo.h / 2; const box = `${M.toFixed(2)} ${ly.toFixed(2)} ${logo.w.toFixed(2)} ${logo.h.toFixed(2)} re f`;
        ops.push(`q ${logo.w.toFixed(2)} 0 0 ${logo.h.toFixed(2)} ${M} ${ly.toFixed(2)} cm /Im1 Do Q`);
        // recolour to the theme: first to grey (Saturation with white), then Screen with the theme colour: black becomes the colour, white stays white
        if (brand.recolor) ops.push(`q /GSat gs 1 1 1 rg ${box} Q`, `q /GScr gs ${DARK} rg ${box} Q`);
        x = M + logo.w + 12;
      }
      if (!logo && brand.name) text(x, PH - 8 - band / 2 - 4.5, clean(brand.name), 13, 'h', DARK);
    }
    ops.push(`${GREEN} rg 0 ${PH - 30 - band} ${PW} 30 re f`);
    text(M, PH - 20 - band, clean(opts.title || 'Report'), 13, 'h', '1 1 1');
    if (opts.subtitle) text(PW - M - width(clean(opts.subtitle), 9), PH - 19 - band, clean(opts.subtitle), 9, false, '1 1 1');
  }
  function text(x, yy, s, size, bold, color) { ops.push(`BT /${bold === 'h' ? 'F3' : bold ? 'F2' : 'F1'} ${size} Tf ${color || '0.06 0.1 0.07'} rg ${x.toFixed(2)} ${yy.toFixed(2)} Td ${hex(s, bold)} Tj ET`); }
  function ensure(h) { if (y - h < M + 14) { pages.push(ops); newPage(); return true; } return false; }
  newPage();
  for (const b of opts.blocks || []) {
    if (b.type === 'space') { y -= b.h || 10; continue; }
    if (b.type === 'heading') {
      ensure(84); y -= 8; text(M, y - 12, clean(b.text), 12.5, 'h', DARK); y -= 18;
      ops.push(`${RULE} RG 0.8 w ${M} ${y - 1} m ${PW - M} ${y - 1} l S`); y -= 8; continue;
    }
    if (b.type === 'p') {
      for (const ln of wrap(b.text, PW - 2 * M, 10, false)) { ensure(14); text(M, y - 10, ln, 10, false); y -= 13.5; }
      y -= 4; continue;
    }
    if (b.type === 'kv') {
      const lw = 150; const vw = PW - 2 * M - lw - 10;
      for (const [k, v] of b.rows) {
        const lines = wrap(v === null || v === undefined || v === '' ? '-' : v, vw, 10, false); const h = Math.max(1, lines.length) * 13 + 3;
        ensure(h); text(M, y - 10, clean(k), 9.5, true, GREY);
        lines.forEach((ln, i) => text(M + lw, y - 10 - i * 13, ln, 10, false));
        y -= h;
      }
      y -= 4; continue;
    }
    if (b.type === 'pair') {                       // two blocks side by side: { left: { title, lines }, right: { title, lines } }
      const colW = (PW - 2 * M - 20) / 2;
      const side = (blk) => [blk.title ? { t: blk.title, bold: 'h' } : null, ...(blk.lines || []).flatMap((l) => wrap(l, colW, 10, false).map((t) => ({ t, bold: false })))].filter(Boolean);
      const L = side(b.left || {}); const R = side(b.right || {});
      const h = Math.max(L.length, R.length) * 13.5 + 6;
      ensure(h);
      L.forEach((ln, i) => text(M, y - 11 - i * 13.5, clean(ln.t), ln.bold ? 11 : 10, ln.bold, ln.bold ? DARK : undefined));
      R.forEach((ln, i) => text(M + colW + 20, y - 11 - i * 13.5, clean(ln.t), ln.bold ? 11 : 10, ln.bold, ln.bold ? DARK : undefined));
      y -= h + 6; continue;
    }
    if (b.type === 'totals') {                     // right-aligned label / amount pairs; a third value true makes the row bold and boxed
      const valueRight = PW - M - 4; const labelRight = PW - M - 150;
      for (const [k, v, strong] of b.rows) {
        const h = strong ? 20 : 15;
        ensure(h);
        if (strong) ops.push(`${LIGHT} rg ${labelRight - 120} ${y - h + 2} ${PW - M - (labelRight - 120)} ${h} re f`);
        const size = strong ? 11 : 10; const kk = clean(k); const vv = clean(v);
        text(labelRight - width(kk, size, !!strong), y - (strong ? 13 : 11), kk, size, !!strong, strong ? DARK : GREY);
        text(valueRight - width(vv, size, !!strong), y - (strong ? 13 : 11), vv, size, !!strong);
        y -= h;
      }
      y -= 8; continue;
    }
    if (b.type === 'table') {
      const cols = b.columns; const total = cols.reduce((a, c) => a + (c.weight || 1), 0); const avail = PW - 2 * M;
      const xs = []; let acc = M; const ws = cols.map((c) => ((c.weight || 1) / total) * avail);
      ws.forEach((w) => { xs.push(acc); acc += w; });
      const pad = 4; const size = 8.5;
      const drawHeader = () => {
        const hl = cols.map((c, i) => wrap(c.header, ws[i] - 2 * pad, size, 'h')); const h = Math.max(...hl.map((l) => l.length)) * 11 + 8;
        ensure(h + 24);
        ops.push(`${HEAD} rg ${M} ${y - h} ${avail} ${h} re f`);
        hl.forEach((lines, i) => lines.forEach((ln, k) => text(c(i).align === 'right' ? xs[i] + ws[i] - pad - width(ln, size, 'h') : xs[i] + pad, y - 11 - k * 11, ln, size, 'h', '1 1 1')));
        y -= h;
      };
      const c = (i) => cols[i];
      if (!b.rows.length) { ensure(30); text(M, y - 14, clean(b.empty || 'No records.'), 10, false, GREY); y -= 26; continue; }
      drawHeader();
      b.rows.forEach((row, ri) => {
        const cells = cols.map((col, i) => wrap(row[col.key] === null || row[col.key] === undefined || row[col.key] === '' ? '-' : row[col.key], ws[i] - 2 * pad, size, false));
        const h = Math.max(...cells.map((l) => l.length)) * 11 + 7;
        if (y - h < M + 14) { pages.push(ops); newPage(); drawHeader(); }
        if (ri % 2) ops.push(`${LIGHT} rg ${M} ${y - h} ${avail} ${h} re f`);
        cells.forEach((lines, i) => lines.forEach((ln, k) => text(cols[i].align === 'right' ? xs[i] + ws[i] - pad - width(ln, size, false) : xs[i] + pad, y - 10 - k * 11, ln, size, false)));
        y -= h;
      });
      ops.push(`0.89 0.91 0.89 RG 0.5 w ${M} ${y} m ${PW - M} ${y} l S`); y -= 10; continue;
    }
  }
  pages.push(ops);

  // assemble the file
  const objs = []; const add = (s) => { objs.push(s); return objs.length; };
  const catalog = add(''); const pagesObj = add('');
  const generated = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  let xobj = '';
  if (logo) {
    const im = brand.image;
    const smask = im.smask ? add({ stream: im.smask, dict: `/Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${im.smask.length}` }) : null;
    const io = add({ stream: im.data, dict: `/Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace ${im.colorSpace} /BitsPerComponent 8 /Filter ${im.filter}${smask ? ` /SMask ${smask} 0 R` : ''} /Length ${im.data.length}` });
    xobj = ` /XObject << /Im1 ${io} 0 R >>`;
    if (brand.recolor) xobj += ' /ExtGState << /GSat << /Type /ExtGState /BM /Saturation >> /GScr << /Type /ExtGState /BM /Screen >> >>';
  }
  const who = (brand && brand.name) || opts.appName || 'Helmsman';
  const foot = opts.footer ? `${who}  |  ${opts.footer}` : `${who}  |  generated ${generated}`;
  const footers = pages.map((p, i) => {
    const pg = `Page ${i + 1} of ${pages.length}`;
    return `BT /F1 8 Tf ${GREY} rg ${M} 22 Td ${hex(clean(foot), false)} Tj ET BT /F1 8 Tf ${GREY} rg ${(PW - M - width(pg, 8, false)).toFixed(2)} 22 Td ${hex(pg, false)} Tj ET`;
  });
  // the fonts: a subset of each, with its widths and a map back to the text (so text can be searched and copied)
  const tag = (k) => { let n = 0; for (const g of used[k].keys()) n = (n * 31 + g) % 308915776; let t = ''; for (let i = 0; i < 6; i++) { t += String.fromCharCode(65 + (n % 26)); n = Math.floor(n / 26); } return t; };
  const fontObj = (k, F) => {
    const f = F.font; const glyphs = [...used[k].keys()].sort((a, b) => a - b);
    const file = zlib.deflateSync(ttf.subset(f, glyphs));
    const ff = add({ stream: file, dict: `/Length ${file.length} /Filter /FlateDecode` });
    const base = `${tag(k)}+${F.name}`; const m = f.metrics;
    const fd = add(`<< /Type /FontDescriptor /FontName /${base} /Flags 32 /FontBBox [${m.bbox.join(' ')}] /ItalicAngle 0 /Ascent ${m.ascent} /Descent ${m.descent} /CapHeight ${m.capHeight} /StemV 80 /FontFile2 ${ff} 0 R >>`);
    const w = glyphs.map((g) => `${g} [${Math.round(f.width1000(g))}]`).join(' ');
    const cid = add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${base} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${fd} 0 R /DW 500 /W [${w}] /CIDToGIDMap /Identity >>`);
    const u16 = (t) => { let o = ''; for (let i = 0; i < t.length; i++) o += t.charCodeAt(i).toString(16).padStart(4, '0'); return o; };
    const pairs = glyphs.map((g) => `<${g.toString(16).padStart(4, '0')}> <${u16(used[k].get(g))}>`);
    let body = ''; for (let i = 0; i < pairs.length; i += 100) { const chunk = pairs.slice(i, i + 100); body += `${chunk.length} beginbfchar\n${chunk.join('\n')}\nendbfchar\n`; }
    const cmap = Buffer.from(`/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${body}endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`, 'latin1');
    const tu = add({ stream: cmap, dict: `/Length ${cmap.length}` });
    return add(`<< /Type /Font /Subtype /Type0 /BaseFont /${base} /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${tu} 0 R >>`);
  };
  const fontRes = Object.entries({ F1: FONTS.body, F2: FONTS.bold, F3: FONTS.heading }).filter(([k]) => used[k].size).map(([k, F]) => `/${k} ${fontObj(k, F)} 0 R`).join(' ');
  const kids = pages.map((p, i) => {
    const content = Buffer.from(`${p.join('\n')}\n${footers[i]}`, 'latin1'); const z = zlib.deflateSync(content);
    const cobj = add({ stream: z, dict: `/Length ${z.length} /Filter /FlateDecode` });
    return add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${PW.toFixed(2)} ${PH.toFixed(2)}] /Resources << /Font << ${fontRes} >>${xobj} >> /Contents ${cobj} 0 R >>`);
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  const utf16 = (t) => { let o = 'FEFF'; for (let i = 0; i < t.length; i++) o += t.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase(); return `<${o}>`; };
  const info = add(`<< /Title ${utf16(clean(opts.title || 'Report'))} /Producer (Helmsman - Telemetry Systems AB) >>`);
  FONTS = null;
  const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')]; const offsets = []; let pos = parts[0].length;
  objs.forEach((o, i) => {
    offsets.push(pos);
    const body = typeof o === 'string' ? Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, 'latin1')
      : Buffer.concat([Buffer.from(`${i + 1} 0 obj\n<< ${o.dict} >>\nstream\n`, 'latin1'), o.stream, Buffer.from('\nendstream\nendobj\n', 'latin1')]);
    parts.push(body); pos += body.length;
  });
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((o) => { xref += `${String(o).padStart(10, '0')} 00000 n \n`; });
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${pos}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

module.exports = { document, wrap, width, clean };
