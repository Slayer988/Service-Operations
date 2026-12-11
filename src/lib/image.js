'use strict';
// Just enough of PNG and JPEG to check an uploaded logo and put it in a PDF. Nothing is executed or rendered: the bytes are only
// parsed. PNG is decoded to raw pixels (8-bit, any colour type, not interlaced) so its transparency can go into the PDF as a soft mask;
// JPEG is passed through as it is (PDFs read baseline and progressive JPEG directly).
const zlib = require('zlib');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** { type: 'png'|'jpeg', width, height, ... } or throws with a message a person can act on. */
function inspect(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) throw new Error('The file is empty or not an image.');
  if (buf.subarray(0, 8).equals(PNG_SIG)) return pngInfo(buf);
  if (buf[0] === 0xff && buf[1] === 0xd8) return jpegInfo(buf);
  throw new Error('Use a PNG or JPEG image (an SVG, GIF, WebP or other file is not accepted).');
}

function chunks(buf) {
  const out = []; let p = 8;
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p); const type = buf.toString('latin1', p + 4, p + 8);
    if (p + 12 + len > buf.length) throw new Error('The PNG file is damaged.');
    out.push({ type, data: buf.subarray(p + 8, p + 8 + len) });
    p += 12 + len;
    if (type === 'IEND') break;
  }
  return out;
}

function pngInfo(buf) {
  const cs = chunks(buf);
  const ihdr = cs.find((c) => c.type === 'IHDR');
  if (!ihdr || ihdr.data.length !== 13) throw new Error('The PNG file is damaged.');
  const width = ihdr.data.readUInt32BE(0); const height = ihdr.data.readUInt32BE(4);
  const depth = ihdr.data[8]; const colorType = ihdr.data[9]; const interlace = ihdr.data[12];
  if (!width || !height || width > 4000 || height > 4000) throw new Error('The image must be at most 4000 x 4000 pixels.');
  if (interlace) throw new Error('Interlaced PNG images are not supported. Save it again without interlacing.');
  const okDepth = colorType === 3 || colorType === 0 ? [1, 2, 4, 8].includes(depth) : depth === 8;
  if (![0, 2, 3, 4, 6].includes(colorType) || !okDepth) throw new Error('Use an ordinary 8-bit PNG (16-bit images are not supported).');
  return { type: 'png', width, height, depth, colorType, chunks: cs };
}

function jpegInfo(buf) {
  let p = 2;
  while (p + 4 < buf.length) {
    if (buf[p] !== 0xff) { p += 1; continue; }
    const marker = buf[p + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    const len = buf.readUInt16BE(p + 2);
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      const height = buf.readUInt16BE(p + 5); const width = buf.readUInt16BE(p + 7); const comps = buf[p + 9];
      if (!width || !height || width > 4000 || height > 4000) throw new Error('The image must be at most 4000 x 4000 pixels.');
      if (![1, 3].includes(comps)) throw new Error('Use an RGB or greyscale JPEG (CMYK is not supported).');
      return { type: 'jpeg', width, height, components: comps };
    }
    p += 2 + len;
  }
  throw new Error('The JPEG file is damaged or of a kind that is not supported.');
}

/** PNG to raw pixels: { width, height, colors: 1|3, pixels: Buffer, alpha: Buffer|null } (8 bits per component). */
function decodePng(buf) {
  const info = pngInfo(buf);
  const { width, height, depth, colorType } = info;
  const idat = Buffer.concat(info.chunks.filter((c) => c.type === 'IDAT').map((c) => c.data));
  let raw;
  const ch0 = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const expected = (Math.ceil((width * ch0 * depth) / 8) + 1) * height;
  // never inflate more than the image can hold (1.28.7, review S8: a small file must not expand to gigabytes)
  try { raw = zlib.inflateSync(idat, { maxOutputLength: expected + 1024 }); } catch (e) { throw new Error('The PNG file is damaged.'); }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const bpp = Math.max(1, (channels * depth) >> 3);                   // bytes per pixel for filtering
  const stride = Math.ceil((width * channels * depth) / 8);
  if (raw.length < (stride + 1) * height) throw new Error('The PNG file is damaged.');
  const out = Buffer.alloc(stride * height);
  for (let r = 0; r < height; r++) {
    const f = raw[r * (stride + 1)]; const src = r * (stride + 1) + 1; const dst = r * stride; const prev = dst - stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i]; const a = i >= bpp ? out[dst + i - bpp] : 0; const b = r ? out[prev + i] : 0; const c = r && i >= bpp ? out[prev + i - bpp] : 0;
      let v;
      if (f === 0) v = x; else if (f === 1) v = x + a; else if (f === 2) v = x + b; else if (f === 3) v = x + ((a + b) >> 1);
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
      else throw new Error('The PNG file is damaged.');
      out[dst + i] = v & 0xff;
    }
  }
  const n = width * height;
  if (colorType === 3) {                                                  // palette: expand, with tRNS transparency
    const plte = info.chunks.find((c) => c.type === 'PLTE'); const trns = info.chunks.find((c) => c.type === 'tRNS');
    if (!plte) throw new Error('The PNG file is damaged.');
    const pixels = Buffer.alloc(n * 3); const alpha = trns ? Buffer.alloc(n, 255) : null; const perByte = 8 / depth; const mask = (1 << depth) - 1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const byte = out[y * stride + Math.floor(x / perByte)]; const idx = (byte >> ((perByte - 1 - (x % perByte)) * depth)) & mask;
        plte.data.copy(pixels, (y * width + x) * 3, idx * 3, idx * 3 + 3);
        if (alpha && idx < trns.data.length) alpha[y * width + x] = trns.data[idx];
      }
    }
    return { width, height, colors: 3, pixels, alpha };
  }
  if (colorType === 0 && depth < 8) {                                    // 1, 2 or 4-bit grey: spread to 0-255
    const pixels = Buffer.alloc(n); const perByte = 8 / depth; const mask = (1 << depth) - 1;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const v = (out[y * stride + Math.floor(x / perByte)] >> ((perByte - 1 - (x % perByte)) * depth)) & mask;
      pixels[y * width + x] = Math.round((v * 255) / mask);
    }
    return { width, height, colors: 1, pixels, alpha: null };
  }
  if (colorType === 0 || colorType === 2) return { width, height, colors: channels, pixels: out, alpha: null };
  const colors = colorType === 4 ? 1 : 3;                                  // grey + alpha, or RGBA: split the alpha off
  const pixels = Buffer.alloc(n * colors); const alpha = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    out.copy(pixels, i * colors, i * (colors + 1), i * (colors + 1) + colors);
    alpha[i] = out[i * (colors + 1) + colors];
  }
  return { width, height, colors, pixels, alpha: alpha.every((v) => v === 255) ? null : alpha };
}

/** An image ready for the PDF writer: { width, height, colorSpace, filter, data, smask } */
function forPdf(buf) {
  const info = inspect(buf);
  if (info.type === 'jpeg') return { width: info.width, height: info.height, colorSpace: info.components === 1 ? '/DeviceGray' : '/DeviceRGB', filter: '/DCTDecode', data: buf, smask: null };
  const d = decodePng(buf);
  return {
    width: d.width, height: d.height, colorSpace: d.colors === 1 ? '/DeviceGray' : '/DeviceRGB', filter: '/FlateDecode', data: zlib.deflateSync(d.pixels),
    smask: d.alpha ? zlib.deflateSync(d.alpha) : null,
  };
}

// 1.29.1: tidy an uploaded PNG logo. Almost-white pixels become pure white (a logo is tinted to the theme colour, and an off-white
// background or edge would show as a coloured box or line), faint lines along the edges are dropped, and the margins are trimmed to
// the logo itself with a little room around it. JPEG logos are left as they are.
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(b) { let c = -1; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function encodePng(w, h, rgba, withAlpha) {
  const ch = withAlpha ? 4 : 3; const raw = Buffer.alloc((w * ch + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let k = 0; k < ch; k++) raw[y * (w * ch + 1) + 1 + x * ch + k] = rgba[(y * w + x) * 4 + k];
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'latin1'), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = withAlpha ? 6 : 2;
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** { buf, changed }: the tidied PNG, or the file unchanged (a JPEG, or nothing to tidy). */
function tidyLogo(buf) {
  if (inspect(buf).type !== 'png') return { buf, changed: false };
  const d = decodePng(buf); const { width: w, height: h } = d; const n = w * h; const rgba = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) rgba[i * 4 + k] = d.colors === 1 ? d.pixels[i] : d.pixels[i * 3 + k];
    rgba[i * 4 + 3] = d.alpha ? d.alpha[i] : 255;
  }
  let whitened = 0;
  const ink = new Uint8Array(n);                     // 1 = part of the logo
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3]; const lo = Math.min(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
    if (a >= 16 && lo >= 232 && lo < 255) { rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; whitened += 1; }
    ink[i] = a >= 16 && Math.min(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]) < 232 ? 1 : 0;
  }
  const col = (x, y0, y1) => { let c = 0; for (let y = y0; y < y1; y++) c += ink[y * w + x]; return c; };
  const row = (y, x0, x1) => { let c = 0; for (let x = x0; x < x1; x++) c += ink[y * w + x]; return c; };
  let x0 = 0; let x1 = w; let y0 = 0; let y1 = h;
  // a thin line along an edge: at most 3 pixels thick, within the outer 8%, with at least 4 clear pixels between it and the logo
  const edge = (count, from, step, limit, size) => {
    let i = from; const end = from + step * Math.max(4, Math.round(size * 0.08));
    while (i !== end && count(i) === 0) i += step;
    let t = 0; while (t < 3 && i + step * t !== end && count(i + step * t) > 0) t += 1;
    let gap = 0; while (gap < 4 && i + step * (t + gap) !== limit && count(i + step * (t + gap)) === 0) gap += 1;
    return t > 0 && t <= 3 && gap >= 4 ? i + step * (t + gap) : from;
  };
  for (let pass = 0; pass < 2; pass++) {
    x0 = edge((x) => col(x, y0, y1), x0, 1, x1, w); x1 = edge((x) => col(x, y0, y1), x1 - 1, -1, x0 - 1, w) + 1;
    y0 = edge((y) => row(y, x0, x1), y0, 1, y1, h); y1 = edge((y) => row(y, x0, x1), y1 - 1, -1, y0 - 1, h) + 1;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x < x0 || x >= x1 || y < y0 || y >= y1) { const i = y * w + x; ink[i] = 0; rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; }
  // the logo's own box, with room around it
  let bx0 = w; let bx1 = -1; let by0 = h; let by1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink[y * w + x]) { if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y; }
  if (bx1 < 0) return { buf, changed: false };     // nothing but background: leave it to the size checks
  const pad = Math.max(2, Math.round(Math.max(bx1 - bx0, by1 - by0) * 0.03));
  bx0 = Math.max(0, bx0 - pad); by0 = Math.max(0, by0 - pad); bx1 = Math.min(w - 1, bx1 + pad); by1 = Math.min(h - 1, by1 + pad);
  const cw = bx1 - bx0 + 1; const chh = by1 - by0 + 1;
  if (!whitened && cw === w && chh === h) return { buf, changed: false };
  const out = Buffer.alloc(cw * chh * 4);
  for (let y = 0; y < chh; y++) rgba.copy(out, y * cw * 4, ((by0 + y) * w + bx0) * 4, ((by0 + y) * w + bx0 + cw) * 4);
  return { buf: encodePng(cw, chh, out, !!d.alpha), changed: true };
}

module.exports = { inspect, decodePng, forPdf, tidyLogo };
