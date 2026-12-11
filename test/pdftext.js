'use strict';
// Tests: everything a PDF says, for searching. The raw file, every Flate stream inflated, and the text drawn on its pages decoded
// through each font's ToUnicode map (1.29.1: text is drawn as glyph codes of embedded fonts, not as readable strings).
const zlib = require('zlib');

module.exports = function pdfText(buf) {
  const s = buf.toString('latin1'); const objs = new Map();
  for (const m of s.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) {
    let body = m[2]; const st = /stream\r?\n/.exec(body);
    if (st) {
      const start = m.index + m[0].indexOf(st[0], m[1].length) + st[0].length; const end = s.indexOf('endstream', start);
      let data = buf.subarray(start, end); if (data[data.length - 1] === 0x0a) data = data.subarray(0, -1);
      try { body = zlib.inflateSync(data).toString('latin1'); } catch (_) { body = data.toString('latin1'); }
    }
    objs.set(m[1], { dict: m[2].slice(0, 400), body });
  }
  const maps = {};
  for (const [, o] of objs) {
    const fonts = /\/Font << ([^>]*)>>/.exec(o.dict); if (!fonts) continue;
    for (const [, key, ref] of fonts[1].matchAll(/\/(F\d) (\d+) 0 R/g)) {
      const t0 = objs.get(ref); const tu = t0 && /\/ToUnicode (\d+) 0 R/.exec(t0.body || t0.dict); if (!tu) continue;
      const map = new Map();
      for (const [, g, u] of objs.get(tu[1]).body.matchAll(/<([0-9a-fA-F]{4})> <([0-9a-fA-F]+)>/g)) {
        let t = ''; for (let i = 0; i < u.length; i += 4) t += String.fromCharCode(parseInt(u.slice(i, i + 4), 16)); map.set(g.toLowerCase(), t);
      }
      maps[key] = map;
    }
  }
  let text = '';
  for (const [, o] of objs) {
    if (!/BT \//.test(o.body)) continue;
    for (const [, key, hex] of o.body.matchAll(/\/(F\d) [\d.]+ Tf[^<]*?<([0-9a-fA-F]*)> Tj/g)) {
      const map = maps[key] || new Map(); let line = '';
      for (let i = 0; i < hex.length; i += 4) line += map.get(hex.slice(i, i + 4).toLowerCase()) || '';
      text += `${line}\n`;
    }
  }
  return `${s}\n${[...objs.values()].map((o) => o.body).join('\n')}\n${text}`;
};
