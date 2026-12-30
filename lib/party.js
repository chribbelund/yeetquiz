'use strict';

// Party games. Each game is a generator that yields one step at a time:
//   intro  - explain what happens next
//   write  - players answer their own tasks (each may get different ones)
//   vote   - players pick one of a few options
//   result - what happened, and what each player got for it
//   leaderboard
// A step's `question` is read aloud when it first appears on the big screen, in
// the quiz's language unless `lang` says otherwise. `soon` lists what comes next,
// so that audio can be made in time.
// PartyGame shows the step, collects the input and resumes the generator with
// it, so a game's script reads top to bottom like its rules.

const { Game, shuffle } = require('./game');
const { cleanAnswer } = require('./creative');

const INTRO_MS = 7000;
const COLLECT_MS = 1200; // time for phones to hand in unfinished answers
const SMALL_GROUP = 8; // up to this many players, everyone gets two duels a round
const MAX_DUELS = 12; // per round; in bigger groups the rest just vote
const MAX_ARTISTS = 8; // drawings per round
const MAX_LIES = 7;

// ---------- helpers ----------

function dealer(questions) {
  let deck = [];
  return () => {
    if (!deck.length) deck = shuffle([...questions]);
    return deck.pop();
  };
}

// Players for a round, those who have had the fewest turns first.
function lineUp(g) {
  const all = [...g.players.values()];
  const here = all.filter((p) => p.connected);
  return shuffle(here.length >= 2 ? here : all).sort((a, b) => (a.turns || 0) - (b.turns || 0));
}

function pairUp(g) {
  const line = lineUp(g);
  const n = line.length;
  const small = n <= SMALL_GROUP;
  const count = small ? n : Math.min(MAX_DUELS, Math.ceil(n / 2));
  const pairs = [];
  for (let i = 0; i < count; i++) {
    // small groups: a ring, so everyone meets both neighbours
    const pair = small ? [line[i], line[(i + 1) % n]] : [line[2 * i], line[(2 * i + 1) % n]];
    pair.forEach((p) => { p.turns = (p.turns || 0) + 1; });
    pairs.push(shuffle(pair.map((p) => p.id)));
  }
  return shuffle(pairs);
}

// Same answer apart from case, punctuation, accents or a leading article?
function key(text) {
  const plain = text.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').trim().replace(/^(the|a|an)\s+/, '');
  return plain.replace(/[^\p{L}\p{N}]/gu, '') || plain;
}

const many = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function tally(votes) {
  const count = new Map();
  for (const id of votes.values()) count.set(id, (count.get(id) || 0) + 1);
  return (id) => count.get(id) || 0;
}

// ---------- games ----------

// Quiplash style: every prompt goes to two players, everyone else picks a winner.
function* duel(g) {
  const deal = dealer(g.quiz.questions);
  for (let round = 1; round <= g.total; round++) {
    const last = round === g.total;
    const boost = last && round > 1 ? 2 : 1;
    g.qIndex = round - 1;
    yield {
      kind: 'intro',
      icon: '⚔️',
      title: boost > 1 ? 'Final round' : `Round ${round}`,
      text: `Each prompt goes to two players. The others vote for the best answer.${boost > 1 ? ' Double points!' : ''}`,
    };

    const duels = pairUp(g).map((ids, id) => ({ id, ids, q: deal() }));
    const tasks = new Map();
    for (const d of duels) {
      for (const pid of d.ids) {
        const { type, question, image, timeLimit } = d.q;
        tasks.set(pid, [...(tasks.get(pid) || []), { id: d.id, type, question, image, seconds: timeLimit }]);
      }
    }
    const answers = yield { kind: 'write', icon: '✍️', title: 'Answer your prompts on your phone', tasks, soon: duels.map((d) => d.q.question) };

    // Duels where nobody answered are dropped.
    const ready = duels
      .map((d) => ({ ...d, sides: d.ids.filter((pid) => g.players.has(pid) && answers.get(pid)?.has(d.id)).map((pid, id) => ({ id, pid, ...answers.get(pid).get(d.id) })) }))
      .filter((d) => d.sides.length);
    for (const [i, d] of ready.entries()) {
      const { type, question, image, points } = d.q;
      const show = { type, question, image, layout: 'duel' };
      const walkover = d.sides.length === 1;
      const votes = walkover ? new Map() : yield {
        kind: 'vote',
        ...show,
        title: `Duel ${i + 1} of ${ready.length}: pick your favourite`,
        options: d.sides,
        ballot: (pid) => (d.ids.includes(pid) ? null : d.sides),
        waiting: 'Your duel is on! Watch the big screen.',
        seconds: 20,
      };
      const count = tally(votes);
      const personal = new Map();
      const entries = d.sides.map((side) => {
        const n = count(side.id);
        const sweep = votes.size > 1 && n === votes.size;
        const share = walkover ? 1 : votes.size ? n / votes.size : 0;
        const won = walkover || n > votes.size / 2;
        const pts = Math.round((1000 * share + (sweep ? 500 : 0)) * points * boost);
        const p = g.award(side.pid, pts, n);
        personal.set(side.pid, {
          icon: sweep ? '⚡' : won ? '👑' : n ? '👏' : '🦗',
          title: walkover ? 'Your rival never answered!' : sweep ? 'Total knockout!' : won ? 'You won the duel!' : n && n * 2 === votes.size ? "It's a tie!" : 'You lost the duel',
          text: walkover ? '' : `You got ${many(n, 'vote')}`,
          points: pts,
          good: won,
        });
        return {
          ...side,
          name: p ? p.name : '',
          note: `${walkover ? 'No contest' : `${Math.round(share * 100)}%`}${pts ? ` · +${pts.toLocaleString('en')}` : ''}`,
          badge: sweep ? '⚡ Knockout +500' : '',
          win: won,
        };
      });
      yield { kind: 'result', ...show, entries, personal, next: i < ready.length - 1 ? 'Next duel →' : last ? 'Final results 🏆' : 'Leaderboard →' };
    }
    if (!last) yield { kind: 'leaderboard' };
  }
}

// Everyone makes up a false answer, then looks for the true one among the lies.
function* lies(g, { show, truth, decoys, points, seconds, task, artist, next, soon }) {
  const tasks = new Map();
  for (const p of g.players.values()) {
    if (p.id === artist) continue;
    tasks.set(p.id, [{
      id: 0, type: 'freetext', question: show.question, image: show.image, drawing: show.drawing, seconds, ...task,
      check: (a) => (key(a.text) === key(truth) ? "That's the real answer! Write something false." : null),
    }]);
  }
  const answers = yield { kind: 'write', icon: '🤥', ...show, tasks };

  // Players who thought of the same lie share it.
  const byKey = new Map();
  for (const [pid, mine] of answers) {
    const text = mine.get(0)?.text;
    if (!text || !g.players.has(pid)) continue;
    const lie = byKey.get(key(text)) || { text, authors: [] };
    lie.authors.push(pid);
    byKey.set(key(text), lie);
  }
  const options = [{ text: truth, authors: [], truth: true }, ...shuffle([...byKey.values()]).slice(0, MAX_LIES)];
  for (const text of decoys) {
    if (options.length >= 4) break;
    if (!options.some((o) => key(o.text) === key(text))) options.push({ text, authors: [] });
  }
  shuffle(options).forEach((o, id) => { o.id = id; });

  const votes = yield {
    kind: 'vote',
    ...show,
    layout: 'lies',
    title: 'Which one is true?',
    options,
    ballot: (pid) => (pid === artist ? null : options.filter((o) => !o.authors.includes(pid))),
    waiting: artist ? 'They are guessing your drawing. Keep a straight face!' : 'Not enough lies to choose from this time.',
    seconds: 30,
  };

  const count = tally(votes);
  const real = options.find((o) => o.truth);
  const personal = new Map();
  for (const p of g.players.values()) {
    const mine = options.find((o) => o.authors.includes(p.id));
    const fooled = mine ? count(mine.id) : 0;
    const isArtist = p.id === artist;
    const right = votes.get(p.id) === real.id;
    const found = isArtist ? count(real.id) : 0;
    const pts = ((right ? 1000 : 0) + 500 * (fooled + found)) * points;
    g.award(p.id, pts, fooled);
    personal.set(p.id, {
      icon: isArtist ? '🎨' : right ? '🔎' : fooled ? '😈' : '🙈',
      title: isArtist ? (found ? 'They got it!' : 'Nobody got it') : right ? 'You found the truth!' : votes.has(p.id) ? 'You were fooled!' : 'No guess',
      text: isArtist ? `${many(found, 'player')} recognised your drawing` : fooled ? `Your lie fooled ${many(fooled, 'player')}` : '',
      points: pts,
      good: isArtist ? found > 0 : right,
    });
  }
  yield {
    kind: 'result',
    ...show,
    layout: 'lies',
    title: artist && g.players.has(artist) ? `Drawn by ${g.players.get(artist).name}` : '',
    entries: options.sort((a, b) => !!b.truth - !!a.truth || count(b.id) - count(a.id)).map((o) => ({
      text: o.text,
      name: o.truth ? 'The truth' : o.authors.length ? o.authors.map((id) => g.players.get(id)?.name).filter(Boolean).join(', ') : 'YeetQuiz made this up',
      note: `${count(o.id)} ${o.truth ? 'found it' : 'fooled'}`,
      win: !!o.truth,
    })),
    personal,
    next,
    soon,
  };
}

function* bluff(g) {
  yield { kind: 'intro', icon: '🤥', title: 'Bluff', text: 'Write a lie that sounds true. Then find the real answer among everyone\'s lies.', soon: [g.quiz.questions[0].question] };
  for (const [i, q] of g.quiz.questions.entries()) {
    g.qIndex = i;
    const last = i === g.total - 1;
    const board = !last && i % 2 === 1;
    yield* lies(g, {
      show: { type: 'freetext', question: q.question, image: q.image, title: 'Write a believable lie on your phone' },
      truth: q.answer,
      decoys: q.decoys,
      points: q.points,
      seconds: q.timeLimit,
      task: { placeholder: 'A believable lie…' },
      next: last ? 'Final results 🏆' : board ? 'Leaderboard →' : 'Next question →',
      soon: last ? [] : [g.quiz.questions[i + 1].question],
    });
    if (board) yield { kind: 'leaderboard' };
  }
}

// Everyone draws a secret title, then the others make up titles for each
// drawing and look for the real one.
function* sketch(g) {
  const deal = dealer(g.quiz.questions);
  for (let round = 1; round <= g.total; round++) {
    const last = round === g.total;
    g.qIndex = round - 1;
    yield { kind: 'intro', icon: '🎨', title: g.total > 1 ? `Round ${round}` : 'Sketchy', text: 'Draw your secret title. Then make up fake titles for the other drawings, and find the real ones.' };
    const jobs = new Map();
    const tasks = new Map();
    for (const p of lineUp(g).slice(0, MAX_ARTISTS)) {
      const q = deal();
      p.turns = (p.turns || 0) + 1;
      jobs.set(p.id, q);
      tasks.set(p.id, [{ id: 0, type: 'drawing', label: 'Draw this. Keep it secret!', question: q.question, seconds: q.timeLimit }]);
    }
    const drawn = yield { kind: 'write', icon: '🎨', title: 'Draw your secret title on your phone', tasks };
    const gallery = shuffle([...drawn].filter(([pid, a]) => g.players.has(pid) && a.has(0)));
    for (const [i, [artist, answer]] of gallery.entries()) {
      const q = jobs.get(artist);
      yield* lies(g, {
        show: { type: 'freetext', question: `Drawing ${i + 1} of ${gallery.length}: what is this?`, lang: 'en', drawing: answer.get(0).drawing, title: 'Make up a title for this drawing' },
        truth: q.question,
        decoys: shuffle(g.quiz.questions.map((x) => x.question)),
        points: q.points,
        seconds: 40,
        task: { placeholder: 'A believable title…' },
        artist,
        next: i < gallery.length - 1 ? 'Next drawing →' : last ? 'Final results 🏆' : 'Leaderboard →',
      });
    }
    if (!last) yield { kind: 'leaderboard' };
  }
}

// Everyone points at the player who fits best; agreeing with the group pays.
function* likely(g) {
  yield { kind: 'intro', icon: '👉', title: 'Most Likely', text: 'Pick the player who fits best. You score when you agree with the group, and when the group picks you.', soon: [g.quiz.questions[0].question] };
  for (const [i, q] of g.quiz.questions.entries()) {
    g.qIndex = i;
    const last = i === g.total - 1;
    const board = !last && i % 3 === 2;
    const show = { type: 'freetext', question: q.question, image: q.image, layout: 'people' };
    const options = [...g.players.values()].map((p, id) => ({ id, pid: p.id, text: p.name })).sort((a, b) => a.text.localeCompare(b.text));
    const votes = yield { kind: 'vote', ...show, title: 'Who fits best?', options, ballot: () => options, waiting: '', seconds: q.timeLimit };
    const count = tally(votes);
    const top = Math.max(0, ...options.map((o) => count(o.id)));
    // it takes at least two votes to be the group's choice
    const chosen = top > 1 ? options.filter((o) => count(o.id) === top) : [];
    const personal = new Map();
    for (const p of g.players.values()) {
      const agreed = chosen.some((o) => o.id === votes.get(p.id));
      const picked = chosen.some((o) => o.pid === p.id);
      const pts = ((agreed ? 500 : 0) + (picked ? 500 : 0)) * q.points;
      g.award(p.id, pts, picked ? 1 : 0);
      const mine = count(options.find((o) => o.pid === p.id)?.id);
      personal.set(p.id, {
        icon: picked ? '👑' : agreed ? '🤝' : '🤷',
        title: picked ? 'The group picked you!' : agreed ? 'You agreed with the group' : !votes.has(p.id) ? 'No pick' : chosen.length ? 'The group disagreed' : 'No agreement at all!',
        text: mine ? `${many(mine, 'player')} picked you` : '',
        points: pts,
        good: picked || agreed,
      });
    }
    yield {
      kind: 'result',
      ...show,
      title: chosen.length ? '' : 'The group could not agree!',
      entries: options.filter((o) => count(o.id)).sort((a, b) => count(b.id) - count(a.id)).slice(0, 8)
        .map((o) => ({ text: o.text, name: '', note: many(count(o.id), 'vote'), win: chosen.includes(o) })),
      personal,
      next: last ? 'Final results 🏆' : board ? 'Leaderboard →' : 'Next question →',
      soon: last ? [] : [g.quiz.questions[i + 1].question],
    };
    if (board) yield { kind: 'leaderboard' };
  }
}

const GAMES = {
  duel: { play: duel, min: 3, votesLabel: ['vote', 'votes'] },
  bluff: { play: bluff, min: 2, votesLabel: ['player fooled', 'players fooled'] },
  sketch: { play: sketch, min: 3, votesLabel: ['player fooled', 'players fooled'] },
  likely: { play: likely, min: 3, votesLabel: ['time picked', 'times picked'] },
};

// ---------- engine ----------

class PartyGame extends Game {
  constructor(manager, pin, quiz) {
    super(manager, pin, quiz);
    this.rules = GAMES[quiz.game] || GAMES.duel;
    this.script = this.rules.play(this);
    this.step = null;
    this.stepNo = 0;
    this.shown = null; // the last step on screen
    this.line = null; // what to read aloud for it
  }

  // ---------- reading aloud ----------

  get introLength() { return INTRO_MS; }
  introDone() { this.advance(); }
  spokenLine() { return this.line; }

  nextLines() {
    if (this.step) return (this.step.soon || []).map((text) => ({ text, lang: this.lang }));
    // In the lobby: the rules. Asking a separate run of the script leaves ours alone.
    return [this.lineFor(this.rules.play({ quiz: this.quiz, total: this.total }).next().value)];
  }

  lineFor(step) {
    if (step.kind === 'intro') return { text: `${step.title}. ${step.text}`, lang: 'en' }; // our own words
    // A question stays up from writing to voting to the result: read it once.
    const before = this.shown;
    const again = before && before.kind !== 'result' && before.question === step.question;
    return step.question && !again ? { text: step.question, lang: step.lang || this.lang } : null;
  }

  get total() { return this.quiz.rounds || (this.rules === GAMES.duel ? 2 : this.quiz.questions.length); }
  get minPlayers() { return this.rules.min; }
  get turn() { return `${this.state}:${this.stepNo}`; }

  award(playerId, points, votes) {
    const p = this.players.get(playerId);
    if (!p) return null;
    p.score += points;
    p.votes += votes;
    return p;
  }

  nextQuestion() { this.advance(); } // called by start()

  // Resume the script with what the last step collected and show the next one.
  advance(input) {
    this.clearTimer();
    this.closing = false;
    const { value: step, done } = this.script.next(input);
    if (done) return this.podium();
    this.step = step;
    this.stepNo += 1;
    this.state = step.kind;
    if (step.kind === 'leaderboard') return this.leaderboard();
    if (step.kind === 'intro') {
      this.introStart = Date.now();
      this.scheduleIntroEnd(this.introStart + INTRO_MS);
      return this.show('party:intro');
    }
    if (step.kind === 'result') return this.show('party:result');
    if (step.kind === 'write') {
      this.answers = new Map(); // playerId -> Map(task id -> answer)
      const seconds = Math.max(0, ...[...step.tasks.values()].map((list) => list.reduce((n, t) => n + t.seconds, 0)));
      this.setClock(seconds);
      this.show('party:write', seconds * 1000 + 300, () => this.closeWriting());
      return this.checkAllDone(); // the writers may already be gone
    }
    this.votes = new Map(); // playerId -> option id
    // Nobody around who can vote: don't make everyone wait for it.
    if (![...this.players.values()].some((p) => (p.connected || this.graceLeft(p)) && this.ballotOf(p.id))) return this.advance(this.votes);
    this.setClock(step.seconds);
    this.show('game:vote', step.seconds * 1000 + 300, () => this.advance(this.votes));
    return this.checkAllDone(); // the only voters may be gone, and not come back
  }

  setClock(seconds) {
    this.seconds = seconds;
    this.endsAt = Date.now() + seconds * 1000;
  }

  show(event, ms, then) {
    this.screen = event;
    this.emitHost(event, this.hostPayload());
    const ranking = this.ranking();
    for (const r of ranking) {
      const p = this.players.get(r.id);
      if (p.socket) p.socket.emit(event, this.playerPayload(p, ranking, r));
    }
    if (ms) this.timer = setTimeout(then, ms);
    this.line = this.lineFor(this.step);
    this.shown = this.step;
    this.speak();
    this.prepareSpeech();
  }

  next() {
    this.touch();
    if (this.state === 'write') this.closeWriting();
    else if (this.state === 'vote') this.advance(this.votes);
    else if (this.state !== 'lobby' && this.state !== 'podium') this.advance();
  }

  closeWriting() {
    if (this.closing) return;
    this.clearTimer();
    this.closing = true;
    this.io.to(this.playerRoom).emit('game:timeup');
    this.timer = setTimeout(() => this.advance(this.answers), COLLECT_MS);
  }

  // ---------- input ----------

  openTasks(playerId) {
    const done = this.answers.get(playerId);
    return (this.step.tasks.get(playerId) || []).filter((t) => !done?.has(t.id));
  }

  answer(playerId, data) {
    if (this.state !== 'write') return { ok: false, error: 'Too late!' };
    if (!this.players.has(playerId)) return { ok: false, error: 'Unknown player' };
    const task = this.openTasks(playerId).find((t) => t.id === data.task);
    if (!task) return { ok: false, error: 'Already answered' };
    const answer = cleanAnswer(task, data);
    const error = answer.error || (task.check && task.check(answer));
    if (error) return { ok: false, error };
    if (!this.answers.has(playerId)) this.answers.set(playerId, new Map());
    this.answers.get(playerId).set(task.id, answer);
    this.touch();
    this.emitHost('game:answered', { answered: this.doneCount() });
    this.checkAllDone();
    return { ok: true };
  }

  // Options for a player, or null when there is nothing to choose between.
  ballotOf(playerId) {
    const list = this.step.ballot(playerId);
    return list && list.length > 1 ? list : null;
  }

  vote(playerId, id) {
    if (this.state !== 'vote') return { ok: false, error: 'Too late!' };
    if (!this.players.has(playerId)) return { ok: false, error: 'Unknown player' };
    if (this.votes.has(playerId)) return { ok: false, error: 'Already voted' };
    if (!this.ballotOf(playerId)?.some((o) => o.id === id)) return { ok: false, error: 'Invalid vote' };
    this.votes.set(playerId, id);
    this.touch();
    this.emitHost('game:answered', { answered: this.votes.size });
    this.checkAllDone();
    return { ok: true };
  }

  doneCount() {
    return [...this.step.tasks.keys()].filter((id) => !this.openTasks(id).length).length;
  }

  checkAllDone() {
    const writing = this.state === 'write';
    if (!writing && this.state !== 'vote') return;
    const busy = [...this.players.values()].filter((p) => (writing ? this.step.tasks.has(p.id) : this.ballotOf(p.id)));
    const isDone = (p) => (writing ? !this.openTasks(p.id).length : this.votes.has(p.id));
    this.moveOnEarly(busy, isDone, () => this.advance(writing ? this.answers : this.votes));
  }

  withdrawEntry() { /* scripts skip players who have been removed */ }

  // ---------- screens ----------

  basePayload() {
    const { type, icon, title, text, question, image, drawing, layout } = this.step;
    const base = { turn: this.turn, index: this.qIndex, total: this.total, type, icon, title, text, question, image, drawing, layout };
    if (this.state === 'intro') base.introMs = Math.max(0, this.introEndsAt - Date.now());
    if (this.state === 'write' || this.state === 'vote') Object.assign(base, { timeLimit: this.seconds, endsAt: this.endsAt, serverNow: Date.now() });
    return base;
  }

  // Never says who wrote what: voting is anonymous until the result.
  options(list) {
    return list.map(({ id, text, items, drawing }) => ({ id, text, items, drawing }));
  }

  hostPayload() {
    const s = this.step;
    const base = this.basePayload();
    if (this.state === 'write') return { ...base, answered: this.doneCount(), writers: s.tasks.size };
    if (this.state === 'vote') return { ...base, entries: this.options(s.options), voted: this.votes.size };
    if (this.state === 'result') {
      return { ...base, next: s.next, entries: s.entries.map(({ text, items, drawing, name, note, badge, win }) => ({ text, items, drawing, name, note, badge, win })) };
    }
    return base;
  }

  playerPayload(p, ranking, r) {
    const base = this.basePayload();
    if (this.state === 'write') {
      const tasks = this.openTasks(p.id).map(({ id, type, label, question, image, drawing, placeholder }) => ({ id, type, label, question, image, drawing, placeholder }));
      return { ...base, step: this.stepNo, tasks, count: (this.step.tasks.get(p.id) || []).length };
    }
    if (this.state === 'vote') {
      const list = this.ballotOf(p.id);
      return list ? { ...base, entries: this.options(list) } : { ...base, waiting: this.step.waiting };
    }
    if (this.state === 'result') return { index: base.index, total: base.total, ...this.step.personal.get(p.id), score: p.score, ...this.place(ranking, r) };
    return base;
  }

  playerState(p) {
    const s = this.playerBase(p);
    if (this.state === 'podium') s.podium = { ...this.scoreboard(), name: p.name };
    else if (this.state === 'vote' && this.votes.has(p.id)) s.voted = true;
    else if (this.state === 'leaderboard') s.screen = this.personalScreen(p, 'game:standing');
    else if (['intro', 'write', 'vote', 'result'].includes(this.state)) {
      const ranking = this.ranking();
      s.screen = { event: this.screen, data: this.playerPayload(p, ranking, ranking.find((r) => r.id === p.id)) };
    }
    return s;
  }

  replayForHost() {
    if (['intro', 'write', 'vote', 'result'].includes(this.state)) this.emitHost(this.screen, this.hostPayload());
    else super.replayForHost();
  }

  scoreboard() {
    return { ...super.scoreboard(), choiceTotal: 0, votesLabel: this.rules.votesLabel };
  }
}

module.exports = { PartyGame };
