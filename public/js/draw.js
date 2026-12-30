'use strict';

// Drawings are lists of strokes on a 1000x1000 canvas, shown as SVG:
// [{ c: colour index, w: width index, p: [x, y, x, y, ...] }]
// The limits match lib/creative.js.
const DRAW = {
  size: 1000,
  colors: ['#1b1035', '#e5484d', '#f58a00', '#f5c400', '#18a957', '#2f7bff', '#8a4bff', '#ffffff'],
  colorNames: ['Black', 'Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Purple', 'Eraser'],
  widths: [10, 26, 70],
  widthNames: ['Thin', 'Medium', 'Thick'],
  maxStrokes: 600,
  maxPoints: 10000,
};

function strokePath(p) {
  if (p.length < 4) return `M${p[0]} ${p[1]}l0 .1`; // a dot
  let d = `M${p[0]} ${p[1]}`;
  // curve through the midpoints so fast strokes still look smooth
  for (let i = 2; i < p.length - 2; i += 2) {
    d += `Q${p[i]} ${p[i + 1]} ${(p[i] + p[i + 2]) / 2} ${(p[i + 1] + p[i + 3]) / 2}`;
  }
  return `${d}L${p[p.length - 2]} ${p[p.length - 1]}`;
}

function strokeSvg(s) {
  return `<path d="${strokePath(s.p.map(Number))}" stroke="${DRAW.colors[s.c] || DRAW.colors[0]}" stroke-width="${DRAW.widths[s.w] || DRAW.widths[0]}"/>`;
}

function drawingSvg(strokes) {
  return `<svg class="sketch" viewBox="0 0 ${DRAW.size} ${DRAW.size}" role="img" aria-label="Drawing">${strokes.map(strokeSvg).join('')}</svg>`;
}

// Drawing pad with colours, brush sizes and undo. Edits `strokes` in place.
function drawPad(root, strokes) {
  let color = 0;
  let width = 1;
  let active = null; // { id, stroke, path }
  let points = strokes.reduce((n, s) => n + s.p.length / 2, 0);

  root.innerHTML = `
    <div class="pad">${drawingSvg(strokes)}</div>
    <div class="pad-tools">
      ${DRAW.colors.map((c, i) => `<button type="button" class="swatch" data-color="${i}" style="--c:${c}" aria-label="${DRAW.colorNames[i]}" title="${DRAW.colorNames[i]}">${i === DRAW.colors.length - 1 ? '🧽' : ''}</button>`).join('')}
    </div>
    <div class="pad-tools">
      ${DRAW.widths.map((w, i) => `<button type="button" class="brush" data-width="${i}" aria-label="${DRAW.widthNames[i]} brush"><i style="width:${8 + i * 8}px;height:${8 + i * 8}px"></i></button>`).join('')}
      <button type="button" class="btn-sm" data-undo>↶ Undo</button>
      <button type="button" class="btn-sm" data-clear>Clear</button>
    </div>`;
  const svg = $('svg', root);

  function sync() {
    $$('[data-color]', root).forEach((b) => b.setAttribute('aria-pressed', Number(b.dataset.color) === color));
    $$('[data-width]', root).forEach((b) => b.setAttribute('aria-pressed', Number(b.dataset.width) === width));
  }
  function redraw() {
    svg.innerHTML = strokes.map(strokeSvg).join('');
    points = strokes.reduce((n, s) => n + s.p.length / 2, 0);
  }
  function point(e) {
    const r = svg.getBoundingClientRect();
    const at = (v, size) => Math.max(0, Math.min(DRAW.size, Math.round((v / size) * DRAW.size)));
    return [at(e.clientX - r.left, r.width), at(e.clientY - r.top, r.height)];
  }

  svg.addEventListener('pointerdown', (e) => {
    if (active || e.button > 0) return;
    e.preventDefault();
    if (strokes.length >= DRAW.maxStrokes || points >= DRAW.maxPoints) return toast('Out of ink! Undo something to keep drawing.', true);
    const stroke = { c: color, w: width, p: point(e) };
    strokes.push(stroke);
    points += 1;
    svg.insertAdjacentHTML('beforeend', strokeSvg(stroke));
    active = { id: e.pointerId, stroke, path: svg.lastElementChild };
    try { svg.setPointerCapture(e.pointerId); } catch (_) { /* pointer already gone */ }
  });
  svg.addEventListener('pointermove', (e) => {
    if (!active || e.pointerId !== active.id || points >= DRAW.maxPoints) return;
    const p = active.stroke.p;
    const [x, y] = point(e);
    if (Math.hypot(x - p[p.length - 2], y - p[p.length - 1]) < 5) return;
    p.push(x, y);
    points += 1;
    active.path.setAttribute('d', strokePath(p));
  });
  const stop = (e) => { if (active && e.pointerId === active.id) active = null; };
  svg.addEventListener('pointerup', stop);
  svg.addEventListener('pointercancel', stop);

  root.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.color) color = Number(b.dataset.color);
    if (b.dataset.width) width = Number(b.dataset.width);
    if (b.hasAttribute('data-undo')) { active = null; strokes.pop(); redraw(); }
    if (b.hasAttribute('data-clear') && strokes.length) { active = null; strokes.length = 0; redraw(); }
    sync();
  });
  sync();
}
