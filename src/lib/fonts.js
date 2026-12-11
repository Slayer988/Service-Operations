'use strict';
// 1.29.1: the typefaces of every document the application produces: Montserrat for titles and headings, Segoe UI for the text.
// Montserrat ships with the application (SIL Open Font License). Segoe UI is Microsoft's and may not be shipped with it: copy
// segoeui.ttf and segoeuib.ttf from a licensed Windows into FONT_DIR (/var/lib/itsm/fonts) and PDFs use them. Until then PDFs use
// Selawik, Microsoft's open-source stand-in for Segoe UI, which has the same letter widths. Excel files name the fonts and the reader's
// computer draws them (Segoe UI is on every Windows computer).
const fs = require('fs');
const path = require('path');
const config = require('../config');
const ttf = require('./ttf');

const OWN = path.join(__dirname, '..', 'fonts');
const HEADING = 'Montserrat'; const BODY = 'Segoe UI';

function first(...files) { for (const f of files) { try { if (f && fs.statSync(f).isFile()) return f; } catch { /* not there */ } } return null; }

/** The three PDF fonts: { body, bold, heading }, each { name, font (parsed), file }. Looked up each time, so fonts added later are used without a restart. */
function pdfFonts() {
  const dir = config.fontDir;
  const pick = (name, files, fallbackName, fallback) => {
    const f = first(...files.map((x) => path.join(dir, x)));
    if (f) { try { return { name, font: ttf.load(f), file: f }; } catch { /* unreadable: fall back */ } }
    return { name: fallbackName, font: ttf.load(path.join(OWN, fallback)), file: path.join(OWN, fallback) };
  };
  return {
    body: pick('SegoeUI', ['segoeui.ttf', 'SegoeUI.ttf', 'Segoe UI.ttf'], 'Selawik', 'Selawik-Regular.ttf'),
    bold: pick('SegoeUI-Bold', ['segoeuib.ttf', 'SegoeUI-Bold.ttf', 'Segoe UI Bold.ttf'], 'Selawik-Bold', 'Selawik-Bold.ttf'),
    heading: pick('Montserrat-SemiBold', ['Montserrat-SemiBold.ttf'], 'Montserrat-SemiBold', 'Montserrat-SemiBold.ttf'),
  };
}

module.exports = { HEADING, BODY, pdfFonts };
