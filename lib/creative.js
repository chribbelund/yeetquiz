'use strict';

// "Creative" questions have no right answer: players write or draw something
// and then vote for their favourite.

const CREATIVE_TYPES = ['freetext', 'drawing', 'fillblank', 'acronym', 'triple', 'emoji'];
const MAX_TEXT = 120;
const MAX_ITEM = 40;
const MAX_EMOJI = 12;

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
    if (!s || !Array.isArray(s.p) || s.p.some((v) => typeof v !== 'number')) continue;
    const n = Math.min(Math.floor(s.p.length / 2), budget);
    if (n < 1) continue;
    const p = s.p.slice(0, n * 2).map((v) => Math.max(0, Math.min(CANVAS, Math.round(v))));
    budget -= n;
    out.push({ c: pick(s.c, COLORS), w: pick(s.w, WIDTHS), p });
  }
  return out.length ? out : null;
}

// "BLT" or "b.l.t." -> ['B', 'L', 'T']
function acronymLetters(v) {
  return (String(v || '').match(/\p{L}/gu) || []).map((c) => c.toUpperCase());
}

// Emoji only, at most MAX_EMOJI of them. Returns '' if there is anything else.
function cleanEmoji(v) {
  const text = cleanText(v).replace(/ /g, '');
  const rest = text.replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d\ufe0f\u{e0020}-\u{e007f}]/gu, '');
  if (rest || !/[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(text)) return '';
  return [...new Intl.Segmenter().segment(text)].slice(0, MAX_EMOJI).map((x) => x.segment).join('');
}

// Checks a player's answer to a creative question. Returns { text }, { items },
// { drawing } or { error }.
function cleanAnswer(q, data) {
  if (q.type === 'drawing') {
    const drawing = cleanDrawing(data.drawing);
    return drawing ? { drawing } : { error: 'Draw something first' };
  }
  if (q.type === 'triple') {
    const items = (Array.isArray(data.items) ? data.items : []).slice(0, 3).map((x) => cleanText(x).slice(0, MAX_ITEM)).filter(Boolean);
    return items.length ? { items } : { error: 'Write something first' };
  }
  const text = cleanText(data.text);
  if (!text) return { error: 'Write something first' };
  if (q.type === 'emoji') {
    const emoji = cleanEmoji(text);
    return emoji ? { text: emoji } : { error: 'Emojis only!' };
  }
  if (q.type === 'acronym') {
    const letters = acronymLetters(q.question);
    const initials = text.split(' ').map((w) => acronymLetters(w)[0]).filter(Boolean);
    if (initials.join() !== letters.join()) return { error: `Write ${letters.length} words starting with ${letters.join(', ')}` };
  }
  return { text };
}

module.exports = { CREATIVE_TYPES, isCreative, cleanText, cleanAnswer, cleanDrawing, acronymLetters };
