'use strict';
// 1.28.9: the user guide videos, watched inside the application (Help > Videos). The films are large, so they are not part of the code:
// they are installed into VIDEO_DIR (install.sh --videos service-operations-videos-<ver>.tar.gz). Their titles, chapters and narration
// are kept here, so the page can list them, jump to a step and show a transcript.
const fs = require('fs');
const path = require('path');
const config = require('../config');
const perms = require('./perms');
const chapters = require('./video_chapters.json');

// which video is "yours", by role; customer videos may be opened by customers, every video by staff
const CATALOGUE = [
  ['01-customer-user', 'customer', ['customer_user', 'customer_admin']],
  ['02-customer-admin', 'customer', ['customer_admin']],
  ['03-service-desk-agent', 'staff', ['agent', 'security_analyst']],
  ['04-specialist-engineer', 'staff', ['engineer', 'technical_team']],
  ['05-service-delivery-manager', 'staff', ['service_manager']],
  ['06-noc-soc-analyst', 'staff', ['security_analyst']],
  ['07-business-development-manager', 'staff', ['bd_manager']],
  ['08-tender-bid-manager', 'staff', ['bid_manager', 'bd_manager']],
  ['09-service-delivery-engineer', 'staff', ['sde', 'technical_team']],
  ['10-contract-sla-manager', 'staff', ['contract_manager', 'legal']],
  ['11-finance', 'staff', ['finance']],
  ['12-procurement-officer', 'staff', ['procurement']],
  ['13-department-head', 'staff', ['dept_head']],
  ['14-management-executive', 'staff', ['management']],
  ['15-platform-administrator', 'staff', ['platform_admin']],
  ['16-auditor-readonly', 'staff', ['auditor', 'readonly']],
].map(([id, who, roles]) => ({ id, who, roles, num: Number(id.slice(0, 2)), ...chapters[id] }));

const BY_ID = new Map(CATALOGUE.map((v) => [v.id, v]));

function dir() { return config.videoDir; }
function fileOf(v) { return path.join(dir(), `ops-guide-${v.id}.mp4`); }
function installed(v) { try { return fs.statSync(fileOf(v)).isFile(); } catch { return false; } }

/** The videos this person may watch: { mine, others }, each entry with `installed`. */
function forUser(user) {
  const customer = user && user.kind === 'customer';
  const roles = perms.rolesOf(user);
  const list = CATALOGUE.filter((v) => !customer || v.who === 'customer').map((v) => ({ ...v, installed: installed(v), mine: v.roles.some((r) => roles.includes(r)) }));
  return { mine: list.filter((v) => v.mine), others: list.filter((v) => !v.mine) };
}

/** One video, or null if it does not exist or this person may not open it. The id is checked against the catalogue (never a path). */
function get(user, id) {
  const v = BY_ID.get(String(id));
  if (!v || !user) return null;
  if (user.kind === 'customer' && v.who !== 'customer') return null;
  if (user.kind !== 'customer' && user.kind !== 'staff') return null;
  return { ...v, installed: installed(v), file: fileOf(v), mine: v.roles.some((r) => perms.rolesOf(user).includes(r)) };
}

const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

module.exports = { CATALOGUE, forUser, get, clock, dir };
