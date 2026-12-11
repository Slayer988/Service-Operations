'use strict';
// Colours for the documents a person downloads (PDF and Excel), taken from the theme they are using. Documents are printed on white
// paper, so each theme gives a strong colour for the title bar and table headings, a darker one for headings and totals, a pale one
// for alternate rows, and a muted grey for labels. Match Device uses the daytime colours (paper is always light).
const themes = require('./themes');

const PALETTES = {
  // the Telemetry Systems AB greens (1.29.1): stamp green bars and headings, underline green rules
  green: { bar: '#056013', head: '#056013', dark: '#056013', light: '#f1f7ec', grey: '#5d6b61', rule: '#1e7001' },
  auto: { bar: '#056013', head: '#056013', dark: '#056013', light: '#f1f7ec', grey: '#5d6b61', rule: '#1e7001' },
};

/** The palette for a theme id, or for a signed-in person (their chosen theme, else Default). */
function palette(themeOrUser) {
  const id = themeOrUser && typeof themeOrUser === 'object' ? themes.resolve(themeOrUser.theme) : themes.resolve(themeOrUser);
  return PALETTES[id] || PALETTES.green;
}

/** "#0b7a1f" -> "0.043 0.478 0.122" (PDF colour operands). */
const pdfRgb = (hex) => [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(3)).join(' ');
/** The colour a recoloured logo takes in each theme: dark parts become this colour, white stays white. */
const logoTint = (themeId) => (PALETTES[themeId] || PALETTES.green).dark;
/** feColorMatrix values that do the same on screen: grey from the luminance, then mixed from the tint (dark) to white (light). */
function logoMatrix(hex) {
  const t = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const row = (c) => { const k = 1 - c; return [0.2126 * k, 0.7152 * k, 0.0722 * k, 0, c].map((n) => +n.toFixed(4)).join(' '); };
  return `${row(t[0])}  ${row(t[1])}  ${row(t[2])}  0 0 0 1 0`;
}
/** "#0b7a1f" -> "FF0B7A1F" (Excel ARGB). */
const argb = (hex) => `FF${hex.slice(1).toUpperCase()}`;

module.exports = { PALETTES, palette, pdfRgb, argb, logoTint, logoMatrix };
