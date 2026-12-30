'use strict';

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

function $(sel, root = document) { return root.querySelector(sel); }
function $$(sel, root = document) { return [...root.querySelectorAll(sel)]; }

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Questions where players write or draw and then vote for a favourite.
const CREATIVE = {
  freetext: { icon: '✍️', label: 'Write', todo: 'Write your answer on your phone' },
  drawing: { icon: '🎨', label: 'Draw', todo: 'Draw your answer on your phone' },
};

function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

function rankLabel(rank) { return ['🥇', '🥈', '🥉'][rank - 1] || rank; }

// Final standings with every player. `me` highlights that player's row.
function scoreboardHtml(d, me) {
  return `<ol class="scoreboard ${d.board.length > 8 ? 'many' : ''}">${d.board.map((p) => {
    const facts = [];
    if (d.choiceTotal) facts.push(`${p.correctCount}/${d.choiceTotal} correct`);
    if (d.hasVotes) facts.push(plural(p.votes, 'vote'));
    return `<li class="${p.name === me ? 'me' : ''}">
      <span class="rank">${rankLabel(p.rank)}</span>
      <span class="name">${esc(p.name)}<small>${facts.join(' · ')}</small></span>
      <span class="pts">${p.score.toLocaleString()}</span>
    </li>`;
  }).join('')}</ol>`;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(msg, isError = false) {
  let el = $('#toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.className = isError ? 'error' : '';
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 100);
}

function slug(s) {
  return String(s || 'quiz').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'quiz';
}

// Strip server-side fields so an exported quiz re-imports cleanly.
function exportable(q) {
  return {
    title: q.title,
    mode: q.mode === 'party' ? 'party' : undefined,
    description: q.description || undefined,
    coverImage: q.coverImage || undefined,
    questions: q.questions.map((x) => ({
      type: CREATIVE[x.type] ? x.type : undefined,
      question: x.question,
      image: x.image || undefined,
      timeLimit: x.timeLimit,
      points: x.points,
      answers: x.answers,
      correct: !x.correct ? undefined : x.correct.length === 1 ? x.correct[0] : x.correct,
    })),
  };
}

function confetti(n = 120) {
  const box = document.createElement('div');
  box.className = 'confetti';
  const colors = ['#ff5a5f', '#00a99d', '#f5a300', '#7c5cff', '#ff6bb5', '#ffffff'];
  for (let i = 0; i < n; i++) {
    const p = document.createElement('i');
    p.style.left = `${Math.random() * 100}%`;
    p.style.background = colors[i % colors.length];
    p.style.animationDuration = `${2.5 + Math.random() * 3}s`;
    p.style.animationDelay = `${Math.random() * 1.5}s`;
    p.style.transform = `rotate(${Math.random() * 360}deg)`;
    box.appendChild(p);
  }
  document.body.appendChild(box);
  setTimeout(() => box.remove(), 8000);
}

// Countdown helper that corrects for clock skew between server and device.
function countdown(endsAt, serverNow, onTick) {
  const skew = Date.now() - serverNow;
  let raf;
  const tick = () => {
    const left = Math.max(0, endsAt + skew - Date.now());
    onTick(left);
    if (left > 0) raf = requestAnimationFrame(tick);
  };
  tick();
  return () => cancelAnimationFrame(raf);
}

const LOGO = '<a class="logo" href="/"><span class="mark">⚡</span><span>YeetQuiz</span></a>';
