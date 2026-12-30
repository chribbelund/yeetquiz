'use strict';

// Who is signed in, the links in the top bar, and quiz cards.
// Pages that load this have <nav id="nav"></nav> in their top bar.

// Resolves to { user: { name, email, admin } | null, registration, email, passwordMin }
const me = api('/api/me').catch(() => ({ user: null, registration: false, email: false, passwordMin: 10 }));

function loginUrl(next = location.pathname + location.search) {
  return `/login?next=${encodeURIComponent(next)}`;
}

// Calls Better Auth, which words its errors as { message, code }.
async function authCall(path, body = {}) {
  const res = await fetch(`/api/auth/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const wait = res.status === 429 ? 'Too many attempts. Wait a few minutes and try again.' : '';
    throw Object.assign(new Error(wait || data.message || data.error || `Request failed (${res.status})`), { code: data.code });
  }
  return data;
}

// Disables a form while its handler runs, and shows what went wrong.
function onSubmit(form, handler) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = $('[type=submit]', form);
    button.disabled = true;
    try { await handler(Object.fromEntries(new FormData(form))); } catch (err) { toast(err.message, true); }
    button.disabled = false;
  });
}

me.then(({ user }) => {
  const nav = $('#nav');
  if (!nav) return;
  const link = (href, label) => `<a href="${esc(href)}" ${location.pathname === href.split('?')[0] ? 'aria-current="page"' : ''}>${esc(label)}</a>`;
  const onLogin = location.pathname === '/login';
  nav.innerHTML = link('/store', 'Quiz store')
    + (user?.admin ? link('/admin', 'Admin') : '')
    + (user ? link('/account', `👤 ${user.name}`) : link(onLogin ? '/login' : loginUrl(), 'Sign in'));
});

// ---------- quiz cards ----------

// Regular quizzes and each party game, with the place and colour they have in lists.
function quizType(q) {
  if (q.mode !== 'party') return { id: 'quiz', name: 'Quiz', order: 0, color: 'var(--a3)', unit: 'question' };
  const id = Object.hasOwn(PARTY_GAMES, q.game) ? q.game : 'duel';
  const { name, rounds } = PARTY_GAMES[id];
  const colors = { duel: 'var(--a0)', bluff: 'var(--a2)', sketch: 'var(--a1)', likely: 'var(--a4)' };
  return { id, name, order: 1 + Object.keys(PARTY_GAMES).indexOf(id), color: colors[id], unit: rounds ? 'prompt' : 'question' };
}

function creditHtml(q) {
  const parts = [];
  if (q.author && !q.mine) parts.push(`by ${esc(q.author)}`);
  if (q.copiedFrom) parts.push(`copied from “${esc(q.copiedFrom.title)}”${q.copiedFrom.author ? ` by ${esc(q.copiedFrom.author)}` : ''}`);
  return parts.length ? `<div class="meta">${parts.join(' · ')}</div>` : '';
}

// Everything the visitor may do with a quiz, besides hosting it.
function quizMenu(q, user) {
  const items = [];
  const add = (act, label) => items.push(`<button data-act="${act}">${label}</button>`);
  if (q.canEdit) items.push(`<a href="/edit?id=${encodeURIComponent(q.id)}">Edit</a>`);
  if (q.mine && !q.blocked) add(q.published ? 'unpublish' : 'publish', q.published ? 'Take out of the store' : 'Publish to the store');
  if (!q.blocked) add('copy', q.mine ? 'Make a copy' : 'Copy to my quizzes');
  add('export', 'Download JSON');
  if (user?.admin && !q.site && !q.blocked) add('site', 'Make site-wide');
  if (user?.admin && q.site) add('unsite', 'Move to my quizzes');
  if (q.published && !q.mine) add('report', 'Report');
  if (q.canEdit) add('delete', 'Delete');
  return `<details class="menu"><summary class="btn btn-sm" aria-label="More for ${esc(q.title)}">⋯</summary><div>${items.join('')}</div></details>`;
}

function quizCard(q, user) {
  const letter = esc([...q.title][0].toUpperCase());
  const type = quizType(q);
  return `
    <article class="quiz-card" data-id="${esc(q.id)}" style="--type:${type.color}">
      <div class="cover"><span aria-hidden="true">${letter}</span>${q.coverImage ? `<img src="${esc(q.coverImage)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}</div>
      <div class="body">
        <div class="type">${type.name}</div>
        <h3>${esc(q.title)}</h3>
        <div class="meta">${plural(q.questionCount, type.unit)}${q.mine && q.published ? ` · <span class="badge">In the store, ${plural(q.votes, 'upvote')}</span>` : ''}</div>
        ${q.blocked ? '<div class="meta bad">An admin took this out of the store.</div>' : ''}
        ${creditHtml(q)}
        ${q.description ? `<p class="desc">${esc(q.description)}</p>` : ''}
      </div>
      <div class="actions">
        <a class="btn btn-dark" href="/host?quiz=${encodeURIComponent(q.id)}" aria-label="Host ${esc(q.title)}">Host</a>
        ${q.published && !q.mine ? `<button class="btn-sm upvote" data-act="vote" aria-pressed="${q.voted}" aria-label="Upvote ${esc(q.title)}, ${plural(q.votes, 'upvote')}">▲ ${q.votes}</button>` : ''}
        ${quizMenu(q, user)}
      </div>
    </article>`;
}

// Shows quizzes in `grid` and runs what people pick on a card. `changed(quiz, act)`
// is called afterwards, so that the page can load its lists again.
function quizGrid(grid, changed) {
  let quizzes = [];
  let user = null;

  // The first letter shows until the cover has loaded, and stays if the link is broken.
  // Tiny covers keep their size instead of being blown up. (These events don't bubble.)
  grid.addEventListener('error', (e) => { if (e.target.tagName === 'IMG') e.target.remove(); }, true);
  grid.addEventListener('load', (e) => {
    if (e.target.tagName !== 'IMG') return;
    const { naturalWidth: width } = e.target;
    e.target.parentElement.classList.add(width && width < 200 ? 'small' : 'loaded');
  }, true);

  const actions = {
    async publish(q) {
      if (!confirm(`Publish “${q.title}” to the quiz store? Everyone can then play it, copy it and see its answers, and your name (${user.name}) is shown with it.`)) return false;
      await api(`/api/quizzes/${q.id}/publish`, { method: 'PUT' });
      return 'It’s in the quiz store ✓';
    },
    async unpublish(q) {
      await api(`/api/quizzes/${q.id}/publish`, { method: 'DELETE' });
      return 'Taken out of the store';
    },
    async copy(q) {
      await api(`/api/quizzes/${q.id}/copy`, { method: 'POST' });
      return 'Copied to your quizzes ✓';
    },
    async export(q) {
      const full = await api(`/api/quizzes/${q.id}`);
      downloadJson(`${slug(full.title)}.json`, exportable(full));
      return '';
    },
    async site(q) {
      const text = q.mine ? `It moves out of your own quizzes${q.published ? ' and the store, and loses its upvotes' : ''}.` : 'The site gets its own copy, which only admins can change.';
      if (!confirm(`Show “${q.title}” on the front page for everyone? ${text}`)) return false;
      await api(`/api/admin/quizzes/${q.id}/site`, { method: 'PUT' });
      return 'It’s on the front page ✓';
    },
    async unsite(q) {
      if (!confirm(`Take “${q.title}” off the front page? It moves to your own quizzes.`)) return false;
      await api(`/api/admin/quizzes/${q.id}/site`, { method: 'DELETE' });
      return 'Moved to your quizzes';
    },
    async report(q) {
      const reason = prompt(`What is wrong with “${q.title}”? The admins will see this.`);
      if (!reason || !reason.trim()) return false;
      await api(`/api/quizzes/${q.id}/report`, { method: 'POST', body: { reason } });
      return 'Thanks, the admins will take a look.';
    },
    async delete(q) {
      if (!confirm(`Delete “${q.title}”? This cannot be undone.`)) return false;
      await api(`/api/quizzes/${q.id}`, { method: 'DELETE' });
      return 'Quiz deleted';
    },
    async vote(q) {
      Object.assign(q, await api(`/api/quizzes/${q.id}/vote`, { method: q.voted ? 'DELETE' : 'PUT' }));
      const b = grid.querySelector(`[data-id="${q.id}"] .upvote`);
      b.setAttribute('aria-pressed', q.voted);
      b.textContent = `▲ ${q.votes}`;
      return '';
    },
  };

  grid.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    const q = b && quizzes.find((x) => x.id === b.closest('[data-id]').dataset.id);
    if (!q) return;
    const { act } = b.dataset;
    b.closest('details')?.removeAttribute('open');
    if (!user && act !== 'export') { location.href = loginUrl(); return; }
    b.disabled = true;
    try {
      const message = await actions[act](q);
      if (message) toast(message);
      if (message !== false && act !== 'vote' && act !== 'export') changed(q, act);
    } catch (err) { toast(err.message, true); }
    b.disabled = false;
  });

  return {
    async show(list) {
      user = (await me).user;
      quizzes = list;
      grid.innerHTML = list.map((q) => quizCard(q, user)).join('');
    },
  };
}

// Only one card menu is open at a time, and a click elsewhere or Escape closes it.
document.addEventListener('click', (e) => {
  $$('details.menu[open]').forEach((d) => { if (!d.contains(e.target)) d.open = false; });
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $$('details.menu[open]').forEach((d) => { d.open = false; });
});
