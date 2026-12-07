'use strict';
// The User Manual: opened from the "?" icon in a new tab. Anyone signed in may read it; each person sees the sections that apply to their role.
const express = require('express');
const manual = require('../lib/manual');
const perms = require('../lib/perms');
const videos = require('../lib/videos');
const { requireLogin } = require('../middleware/auth');

const router = express.Router();

router.get('/manual', requireLogin, (req, res) => {
  const sections = manual.forUser(req.user);
  res.render('manual', { title: 'User Manual', sections, inline: manual.inline, myRole: myRole(req.user), customer: req.user.kind === 'customer', myVideos: videos.forUser(req.user).mine });
});

const myRole = (user) => perms.rolesOf(user).map((r) => perms.ROLE_LABELS[r]).filter(Boolean).join(' + ') || '';

// 1.28.9: the user guide videos. Customers see the customer videos; staff see all, theirs first.
router.get('/manual/videos', requireLogin, (req, res) => {
  const { mine, others } = videos.forUser(req.user);
  res.render('videos', { title: 'Videos', mine, others, clock: videos.clock, myRole: myRole(req.user), anyInstalled: [...mine, ...others].some((v) => v.installed) });
});

router.get('/manual/videos/:id', requireLogin, (req, res) => {
  const v = videos.get(req.user, req.params.id);
  if (!v) return res.status(404).render('error', { title: 'Not found', message: 'There is no such video.' });
  const { mine, others } = videos.forUser(req.user);
  res.render('video', { title: v.title, v, list: [...mine, ...others], clock: videos.clock });
});

// the film itself; express answers Range requests, so the player can jump to any step without downloading the whole file
router.get('/manual/videos/:id/film.mp4', requireLogin, (req, res) => {
  const v = videos.get(req.user, req.params.id);
  if (!v || !v.installed) return res.status(404).type('text/plain').send('Not found');
  res.sendFile(v.file, { headers: { 'Content-Type': 'video/mp4', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' } });
});

module.exports = router;
