'use strict';

// "Creative" questions have no right answer: players write or draw something
// and then vote for their favourite.

const CREATIVE_TYPES = ['freetext', 'drawing'];
const MAX_TEXT = 120;

// Drawings are sent as strokes on a 1000x1000 canvas rather than as images:
// small, sharp on any screen, and nothing but numbers to validate.
// Keep in step with DRAW in public/js/draw.js.
const CANVAS = 1000;
const COLORS = 8;
const WIDTHS = 3;
const MAX_STROKES = 600;
const MAX_POINTS = 10000;

function isCreative(q) {
  return !!q && CREATIVE_TYPES.includes(q.type);
}

function cleanText(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
}

function pick(v, count) {
  return Number.isInteger(v) && v >= 0 && v < count ? v : 0;
}

// Returns [{ c: colour index, w: width index, p: [x, y, x, y, ...] }] or null.
function cleanDrawing(input) {
  if (!Array.isArray(input)) return null;
  const out = [];
  let budget = MAX_POINTS;
  for (const s of input.slice(0, MAX_STROKES)) {
    if (!s || !Array.isArray(s.p)) continue;
    const n = Math.min(Math.floor(s.p.length / 2), budget);
    if (n < 1) continue;
    const p = s.p.slice(0, n * 2).map((v) => Math.max(0, Math.min(CANVAS, Math.round(Number(v)) || 0)));
    budget -= n;
    out.push({ c: pick(s.c, COLORS), w: pick(s.w, WIDTHS), p });
  }
  return out.length ? out : null;
}

module.exports = { isCreative, cleanText, cleanDrawing };
