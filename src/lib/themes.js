'use strict';
// Colour themes: two (1.29.1): Service Green, the default, and Match Device (green by day, dark when the device is in dark mode). Default, Sunset Orange
// and Ocean Blue were removed in 1.29.1, Midnight Dark in 1.20.0. A theme is only a set of CSS variables (see app.css, html[data-theme=...]); the server writes the chosen
// id into <html data-theme="..."> so there is no inline style or script (strict CSP) and no flash of the wrong colours.
// People change theme only with the switch icon next to the notification bell.
const THEMES = [
  { id: 'green',    label: 'Service Green',  text: 'Fresh green on white. The default.' },
  { id: 'auto',     label: 'Match Device',   text: 'Green by day, dark when your device is in dark mode.' },
];
const IDS = THEMES.map((t) => t.id);
const DEFAULT = 'green';

const valid = (id) => (typeof id === 'string' && IDS.includes(id) ? id : null);

/** The theme to render: the person's own choice (stored for them, or remembered in this browser when signed out), else Service Green. */
const resolve = (own) => valid(own) || DEFAULT;

/** A same-site path to return to after switching theme (never an absolute URL or a protocol-relative one). */
function safeBack(p) { const s = String(p || ''); return /^\/(?![/\\])[^\r\n]*$/.test(s) && s.length < 500 ? s : '/'; }

module.exports = { THEMES, IDS, DEFAULT, valid, resolve, safeBack };
