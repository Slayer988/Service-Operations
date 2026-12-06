'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const av = require('./av');

const dirs = {
  tmp: path.join(config.storageDir, 'tmp'),
  files: path.join(config.storageDir, 'attachments'),
  mail: path.join(config.storageDir, 'inbound'),
};
function ensureDirs() { for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true, mode: 0o750 }); }

function safeName(name) {
  // trailing dots and spaces are dropped (Windows drops them when saving, so "setup.exe." would become setup.exe: audit M2)
  const base = path.basename(String(name || 'file')).replace(/[\u0000-\u001F"\\/<>:|?*\u202E\u200E\u200F]/g, '_').trim().replace(/[.\s]+$/, '');
  return (base || 'file').slice(0, 180);
}
/** Programs are refused by their content too, whatever they are called (audit M2). */
function executableKind(data) {
  if (!data || data.length < 4) return null;
  if (data[0] === 0x4d && data[1] === 0x5a) return 'Windows';                                                 // MZ
  if (data[0] === 0x7f && data[1] === 0x45 && data[2] === 0x4c && data[3] === 0x46) return 'Linux';            // ELF
  const m = data.readUInt32BE(0);
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(m)) return 'macOS or Java';         // Mach-O, fat binary / class
  if (data[0] === 0x23 && data[1] === 0x21) return 'script';                                                   // #!
  return null;
}
function extOf(name) { const m = /\.([A-Za-z0-9]{1,10})$/.exec(name); return m ? m[1].toLowerCase() : ''; }

/**
 * Validate and store one file (already on disk or in memory). Returns the row values for `attachments`,
 * or { rejected: reason }. Blocked types and oversize files are refused (EMAIL-008).
 */
async function storeFile({ srcPath, buffer, filename, mime, maxBytes, blockedExt }) {
  const name = safeName(filename);
  const ext = extOf(name);
  if (blockedExt.includes(ext)) return { rejected: `File type .${ext} is not allowed` };
  const data = buffer || await fsp.readFile(srcPath);
  const kind = executableKind(data);
  if (kind) return { rejected: `File is a program (${kind}), which is not allowed` };
  if (data.length > maxBytes) return { rejected: `File is larger than ${Math.round(maxBytes / 1048576)} MB` };
  if (data.length === 0) return { rejected: 'File is empty' };
  ensureDirs();
  const storageName = crypto.randomBytes(24).toString('hex');
  const dest = path.join(dirs.files, storageName);
  await fsp.writeFile(dest, data, { mode: 0o640, flag: 'wx' });
  const scan = await av.scan(dest);
  if (scan === 'infected') {
    await fsp.unlink(dest).catch(() => {});
    return { rejected: 'File failed the malware scan' };
  }
  return {
    filename: name, mime: String(mime || 'application/octet-stream').slice(0, 120), size_bytes: data.length,
    sha256: crypto.createHash('sha256').update(data).digest('hex'), storage_name: storageName, scan_status: scan,
  };
}

function attachmentPath(storageName) {
  if (!/^[a-f0-9]{48}$/.test(storageName)) throw new Error('bad storage name');
  return path.join(dirs.files, storageName);
}
async function saveRaw(buffer) {
  ensureDirs();
  const name = crypto.randomBytes(24).toString('hex') + '.eml';
  await fsp.writeFile(path.join(dirs.mail, name), buffer, { mode: 0o640, flag: 'wx' });
  return name;
}
async function readRaw(name) {
  if (!/^[a-f0-9]{48}\.eml$/.test(name)) throw new Error('bad raw name');
  return fsp.readFile(path.join(dirs.mail, name));
}
async function removeTmp(files) {
  for (const f of files || []) if (f && f.path) await fsp.unlink(f.path).catch(() => {});
}
/** Upload files older than an hour that no request is using any more (the daily job). Returns how many were removed. */
async function sweepTmp(maxAgeMs = 3600000) {
  ensureDirs();
  let n = 0;
  for (const name of await fsp.readdir(dirs.tmp).catch(() => [])) {
    const f = path.join(dirs.tmp, name);
    const st = await fsp.stat(f).catch(() => null);
    if (st && st.isFile() && Date.now() - st.mtimeMs > maxAgeMs) { await fsp.unlink(f).catch(() => {}); n += 1; }
  }
  return n;
}

/** Remove a stored attachment or original e-mail from disk (retention). Missing files are not an error. */
async function removeStored(name) {
  const file = /\.eml$/.test(name) ? path.join(dirs.mail, path.basename(name)) : attachmentPath(name);
  await fsp.unlink(file).catch(() => {});
}

module.exports = { sweepTmp, executableKind, dirs, ensureDirs, storeFile, attachmentPath, saveRaw, readRaw, removeTmp, removeStored, safeName };
