'use strict';

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

function $(sel, root = document) { return root.querySelector(sel); }
function $$(sel, root = document) { return [...root.querySelectorAll(sel)]; }

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Questions where players write or draw and then vote for a favourite.
const CREATIVE = {
  freetext: { icon: '✍️', label: 'Write', time: 60, hint: 'e.g. The worst thing to say at a wedding', todo: 'Write your answer on your phone', placeholder: 'Your funniest answer…' },
  fillblank: { icon: '🧩', label: 'Fill the blank', time: 60, hint: 'e.g. My neighbour was arrested for ___ in public', todo: 'Fill in the blank on your phone', placeholder: 'What goes in the blank?' },
  acronym: { icon: '🔤', label: 'Acronym', time: 60, hint: 'e.g. BLT (2 to 6 letters)', todo: 'What do the letters stand for?', placeholder: 'One word for each letter' },
  triple: { icon: '3️⃣', label: 'Three things', time: 90, hint: 'e.g. Three things you never want to hear from a pilot', todo: 'Write three things on your phone', placeholder: '' },
  emoji: { icon: '😂', label: 'Emoji only', time: 45, hint: 'e.g. Describe your last holiday', todo: 'Answer with emojis only', placeholder: 'Emojis only' },
  drawing: { icon: '🎨', label: 'Draw', time: 90, hint: 'e.g. Draw a cat with a terrible secret', todo: 'Draw your answer on your phone', placeholder: '' },
};

// Party games. `question` describes the game's own question type; duels use the
// creative types above instead.
const PARTY_GAMES = {
  duel: { icon: '⚔️', name: 'Duel', about: 'One on one: each prompt goes to two players, and the others vote for the best answer.', players: 3, rounds: true },
  bluff: { icon: '🤥', name: 'Bluff', about: 'Write a believable lie, then find the true answer among the lies.', players: 2, question: { label: 'Question', time: 45, hint: 'e.g. What is the national animal of Scotland?' } },
  sketch: { icon: '🎨', name: 'Sketchy', about: 'Draw a secret title. The others make up fake ones and try to find the real one.', players: 3, rounds: true, question: { label: 'Title to draw', time: 90, hint: 'e.g. A cat doing its taxes' } },
  likely: { icon: '👉', name: 'Most Likely', about: 'Point out the player who fits best, and score when you agree with the group.', players: 3, question: { label: 'Who is most likely…', time: 20, hint: 'e.g. Who would survive longest in a zombie apocalypse?' } },
};

// One written or drawn answer. `d` is the question it belongs to.
function answerHtml(e, d) {
  if (e.drawing) return drawingSvg(e.drawing);
  if (e.items) return `<ol class="items">${e.items.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>`;
  if (d.type === 'fillblank') {
    const [before, ...after] = d.question.split(/_{2,}/);
    return `<span>${esc(before)}<mark>${esc(e.text)}</mark>${esc(after.join('___'))}</span>`;
  }
  return `<span class="${d.type === 'emoji' ? 'emoji' : ''}">${esc(e.text)}</span>`;
}

function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

function rankLabel(rank) { return ['🥇', '🥈', '🥉'][rank - 1] || rank; }

// Final standings with every player. `me` highlights that player's row.
function scoreboardHtml(d, me) {
  return `<ol class="scoreboard ${d.board.length > 8 ? 'many' : ''}">${d.board.map((p) => {
    const facts = [];
    if (d.choiceTotal) facts.push(`${p.correctCount}/${d.choiceTotal} correct`);
    if (d.votesLabel) facts.push(`${p.votes} ${d.votesLabel[p.votes === 1 ? 0 : 1]}`);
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
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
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
    game: q.game,
    rounds: q.rounds,
    description: q.description || undefined,
    coverImage: q.coverImage || undefined,
    questions: q.questions.map((x) => ({
      type: x.type === 'choice' ? undefined : x.type,
      question: x.question,
      image: x.image || undefined,
      timeLimit: x.timeLimit,
      points: x.points,
      answers: x.answers,
      answer: x.answer,
      decoys: x.decoys && x.decoys.length ? x.decoys : undefined,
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
