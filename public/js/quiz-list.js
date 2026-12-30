'use strict';

// A list of quizzes with search, a filter and sorting by type, pages and
// "Play random". Needs common.js and account.js.

const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;

// `root` gets the controls and cards, and `randomBtn` hosts a random quiz from what
// the filters leave over. The view is kept in the address, under names that start
// with `prefix`, so that reloading or going back returns to the same page.
function quizList(root, { prefix = '', title, randomBtn, emptyHtml, changed }) {
  const PAGE_SIZE = 12;
  const LAST_RANDOM = 'yeetquiz:lastRandom';
  root.innerHTML = `
    <div class="controls hidden">
      <div class="toolbar">
        <div class="search-box">${icon('search')}<input type="search" placeholder="Search quizzes" aria-label="Search: ${esc(title.textContent)}"></div>
        <label class="sort"><span>Sort by</span>
          <select>
            <option value="recent">Recently updated</option>
            <option value="type">Quiz type</option>
            <option value="title">Title (A–Z)</option>
            <option value="longest">Most questions</option>
            <option value="shortest">Fewest questions</option>
          </select>
        </label>
      </div>
      <div class="type-filter" role="group" aria-label="Filter by quiz type"></div>
    </div>
    <div class="quiz-grid">${'<div class="quiz-card skeleton" aria-hidden="true"></div>'.repeat(4)}</div>
    <div class="empty hidden"></div>
    <div class="list-foot hidden"><p role="status"></p><nav class="pager hidden" aria-label="Pages: ${esc(title.textContent)}"></nav></div>`;

  const search = $('input', root);
  const sort = $('select', root);
  const chips = $('.type-filter', root);
  const pager = $('.pager', root);
  const empty = $('.empty', root);
  const grid = quizGrid($('.quiz-grid', root), changed);
  title.tabIndex = -1; // gets the focus when the page changes
  let quizzes = [];

  // ----- the view, and its place in the address -----
  const params = new URLSearchParams(location.search);
  const param = (k) => params.get(prefix + k) || '';
  const view = { q: param('q'), type: param('type'), sort: param('sort'), page: Math.max(1, parseInt(param('page'), 10) || 1) };
  if (![...sort.options].some((o) => o.value === view.sort)) view.sort = 'recent';
  search.value = view.q;
  sort.value = view.sort;

  function saveView() {
    const p = new URLSearchParams(location.search);
    const defaults = { q: '', type: '', sort: 'recent', page: 1 };
    for (const [k, v] of Object.entries(view)) {
      if (v === defaults[k]) p.delete(prefix + k); else p.set(prefix + k, v);
    }
    const query = p.toString();
    history.replaceState(null, '', query ? `?${query}` : location.pathname);
  }

  // ----- filtering and sorting -----
  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
  const byTitle = (a, b) => collator.compare(a.title, b.title);
  const sorts = {
    recent: (a, b) => b.updatedAt.localeCompare(a.updatedAt),
    type: (a, b) => quizType(a).order - quizType(b).order || byTitle(a, b),
    title: byTitle,
    longest: (a, b) => b.questionCount - a.questionCount || byTitle(a, b),
    shortest: (a, b) => a.questionCount - b.questionCount || byTitle(a, b),
  };

  function matches() {
    const term = view.q.trim().toLowerCase();
    return quizzes
      .filter((q) => !view.type || quizType(q).id === view.type)
      .filter((q) => !term || [q.title, q.description, quizType(q).name].some((s) => (s || '').toLowerCase().includes(term)))
      .sort(sorts[view.sort]);
  }

  // ----- drawing -----
  function renderChips() {
    const types = new Map();
    quizzes.forEach((q) => { const t = quizType(q); types.set(t.id, { ...t, count: (types.get(t.id)?.count || 0) + 1 }); });
    if (!types.has(view.type)) view.type = '';
    const chip = (id, name, count, color) => `<button data-type="${id}" aria-pressed="${view.type === id}">${color ? `<i style="background:${color}"></i>` : ''}${name} <span>${count}</span></button>`;
    chips.innerHTML = chip('', 'All', quizzes.length)
      + [...types.values()].sort((a, b) => a.order - b.order).map((t) => chip(t.id, t.name, t.count, t.color)).join('');
    chips.classList.toggle('hidden', types.size < 2);
  }

  // First, last, current and its neighbours. null is a gap.
  function pageNumbers(pages) {
    const keep = [...new Set([1, view.page - 1, view.page, view.page + 1, pages])].filter((n) => n >= 1 && n <= pages);
    return keep.flatMap((n, i) => {
      const step = i ? n - keep[i - 1] : 1;
      return step === 1 ? [n] : step === 2 ? [n - 1, n] : [null, n];
    });
  }

  function renderPager(pages) {
    const { page } = view;
    pager.classList.toggle('hidden', pages < 2);
    pager.innerHTML = `<button data-page="${page - 1}" aria-label="Previous page" ${page === 1 ? 'disabled' : ''}>${icon('prev')}</button>`
      + pageNumbers(pages).map((n) => (n ? `<button data-page="${n}" aria-label="Page ${n}" ${n === page ? 'aria-current="page"' : ''}>${n}</button>` : '<span aria-hidden="true">…</span>')).join('')
      + `<button data-page="${page + 1}" aria-label="Next page" ${page === pages ? 'disabled' : ''}>${icon('next')}</button>`;
  }

  async function render() {
    renderChips();
    const list = matches();
    const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    view.page = Math.min(view.page, pages);
    const start = (view.page - 1) * PAGE_SIZE;
    const shown = list.slice(start, start + PAGE_SIZE);

    $('.controls', root).classList.toggle('hidden', quizzes.length < 2);
    empty.classList.toggle('hidden', list.length > 0);
    empty.innerHTML = quizzes.length ? '<p>No quizzes match your search or filter.</p><button data-clear>Clear filters</button>' : emptyHtml;
    $('.list-foot', root).classList.toggle('hidden', !list.length);
    $('.list-foot p', root).textContent = pages > 1
      ? `Showing ${start + 1}–${start + shown.length} of ${list.length} quizzes`
      : `${list.length} ${list.length === 1 ? 'quiz' : 'quizzes'}`;
    renderPager(pages);
    randomBtn.disabled = !list.length;
    randomBtn.title = list.length === quizzes.length ? 'Host a random quiz from this list' : `Host a random quiz from the ${list.length} that match`;
    saveView();
    await grid.show(shown);
  }

  // ----- controls -----
  const change = (part) => { Object.assign(view, { page: 1 }, part); return render(); };
  search.addEventListener('input', () => change({ q: search.value }));
  sort.addEventListener('change', () => change({ sort: sort.value }));
  chips.addEventListener('click', (e) => {
    const b = e.target.closest('[data-type]');
    if (!b) return;
    change({ type: b.dataset.type });
    $('[aria-pressed=true]', chips).focus(); // the clicked button was replaced
  });
  empty.addEventListener('click', (e) => {
    if (!e.target.closest('[data-clear]')) return;
    search.value = '';
    change({ q: '', type: '' });
    search.focus();
  });
  pager.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-page]');
    if (!b) return;
    await change({ page: Number(b.dataset.page) });
    title.focus({ preventScroll: true });
    title.scrollIntoView();
  });

  // Every page counts, and the same quiz never comes up twice in a row.
  randomBtn.addEventListener('click', () => {
    let pool = matches();
    if (pool.length > 1) pool = pool.filter((q) => q.id !== sessionStorage.getItem(LAST_RANDOM));
    const pick = pool[Math.floor(Math.random() * pool.length)];
    if (!pick) return;
    sessionStorage.setItem(LAST_RANDOM, pick.id);
    location.href = `/host?quiz=${encodeURIComponent(pick.id)}`;
  });

  return {
    show(list) { quizzes = list; return render(); },
    // Loading failed. A list that is already there stays.
    failed(retry) {
      if (!$('.skeleton', root)) return;
      $('.quiz-grid', root).innerHTML = '';
      empty.innerHTML = '<p>The quizzes could not be loaded.</p><button>Try again</button>';
      $('button', empty).addEventListener('click', retry);
      empty.classList.remove('hidden');
    },
  };
}
