'use strict';

// Live game engine. Everything lives in memory: games are short-lived and
// only quizzes need to survive a restart.

const crypto = require('crypto');
const { isCreative, cleanAnswer } = require('./creative');
const { quizLanguage } = require('./speech');

const INTRO_MS = 4000; // "get ready" screen showing the question before answers open
// Answers are dealt onto the big screen one at a time before the clock starts.
const DEAL_LEAD_MS = 900; // question moves up into place
const DEAL_TAIL_MS = 400; // breather after the last answer lands
const dealStepMs = (answerCount) => (answerCount > 4 ? 1300 : 1600);
const SPEECH_TAIL_MS = 500; // pause between the question being read out and what comes next
const COLLECT_MS = 1200; // time for phones to hand in unfinished answers when writing/drawing closes
const REJOIN_GRACE_MS = 5000; // a player who drops (page reload, wifi blip) is still waited for this long
const MAX_BALLOT = 12; // most answers one player is asked to choose between
const MAX_PLAYERS = 300;
const HOST_GRACE_MS = 15 * 60 * 1000; // keep a game this long after the host disconnects
const NAME_HOLD_MS = 10 * 1000; // in the lobby, how long an absent player's nickname stays reserved
const HOST_AWAY_MS = 3000; // tell players the host is away after this long, so a reload goes unnoticed
const IDLE_MS = 3 * 60 * 60 * 1000; // drop any game idle this long

function token() {
  return crypto.randomBytes(16).toString('hex');
}

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function cleanName(name) {
  return String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20);
}

class Game {
  constructor(manager, pin, quiz) {
    this.manager = manager;
    this.io = manager.io;
    this.pin = pin;
    this.quiz = quiz; // snapshot, so editing the quiz mid-game does nothing weird
    this.hostToken = token();
    this.hostSocket = null;
    this.hostTab = null; // id of the browser tab that hosts
    this.hostGoneAt = null;
    this.hostAway = false; // players have been told the host is away
    this.awayTimer = null;
    this.players = new Map(); // playerId -> player
    this.parked = new Map(); // seats of players who were away when the game started
    this.removed = new Set(); // ids of players the host removed
    this.state = 'lobby'; // lobby | intro | dealing | question | vote | reveal | leaderboard | podium
    this.qIndex = -1;
    this.questionStart = 0;
    this.dealStart = 0;
    this.answers = new Map(); // playerId -> { choice | text | drawing, ms } for current question
    this.closing = false; // creative question: collecting unfinished answers
    this.entries = []; // creative question: answers up for the vote
    this.votes = new Map(); // playerId -> entry id
    this.voteEndsAt = 0;
    this.seats = 0;
    this.timer = null;
    this.earlyTimer = null; // moves on before the time limit, see moveOnEarly
    this.voiceOn = false; // host wants questions read aloud (off when muted)
    this.speakRun = 0;
    this.lang = quizLanguage(quiz);
    this.introStart = 0;
    this.introEndsAt = 0;
    this.locked = false; // when true, no new players can join
    this.touch();
  }

  get room() { return `game:${this.pin}`; }
  get playerRoom() { return `game:${this.pin}:players`; }
  get total() { return this.quiz.questions.length; } // questions (or rounds)
  get minPlayers() { return 1; }
  get question() { return this.quiz.questions[this.qIndex]; }
  // Identifies the current screen, so a phone can tell whether an answer it
  // could not send still belongs to it.
  get turn() { return `${this.state}:${this.qIndex}`; }

  touch() { this.lastActivity = Date.now(); }

  clearTimer() {
    clearTimeout(this.timer);
    clearTimeout(this.earlyTimer);
    this.timer = null;
    this.earlyTimer = null;
  }

  // ---------- host ----------

  // Is someone other than this tab hosting right now?
  hostedElsewhere(tab) {
    return !!this.hostSocket && this.hostTab !== tab;
  }

  attachHost(socket, tab) {
    if (this.hostSocket && this.hostSocket.id !== socket.id) {
      this.hostSocket.emit('host:replaced');
      this.hostSocket.leave(this.room);
    }
    this.hostSocket = socket;
    this.hostTab = tab;
    this.hostGoneAt = null;
    clearTimeout(this.awayTimer);
    this.setHostAway(false);
    socket.join(this.room);
    socket.data.hostPin = this.pin;
    this.touch();
  }

  detachHost(socket) {
    if (this.hostSocket && this.hostSocket.id === socket.id) {
      this.hostSocket = null;
      this.hostGoneAt = Date.now();
      clearTimeout(this.awayTimer);
      this.awayTimer = setTimeout(() => this.setHostAway(true), HOST_AWAY_MS);
    }
  }

  setHostAway(away) {
    if (away && this.state === 'podium') return; // nothing left to wait for
    if (this.hostAway === away) return;
    this.hostAway = away;
    this.io.to(this.playerRoom).emit('host:status', { away });
  }

  emitHost(event, payload) {
    if (this.hostSocket) this.hostSocket.emit(event, payload);
  }

  // ---------- reading aloud (host screen only) ----------

  get introLength() { return INTRO_MS; }
  introDone() { this.dealAnswers(); }

  // What to read on the current screen, as { text, lang }, or null.
  spokenLine() {
    return this.state === 'intro' ? { text: this.question.question, lang: this.lang } : null;
  }

  // What will be read soon.
  nextLines() {
    const next = this.quiz.questions[this.qIndex + 1];
    return next ? [{ text: next.question, lang: this.lang }] : [];
  }

  // `speak` starts reading what is already on screen.
  setVoice(on, speak = true) {
    this.voiceOn = !!on;
    this.speakRun += 1; // a clip that is still being made is out of date
    if (!this.voiceOn) {
      // Muted halfway: no need to wait for the voice any more.
      if (this.state === 'intro') this.scheduleIntroEnd(Math.max(this.introStart + this.introLength, Date.now() + 500));
    } else if (!this.spokenLine()) this.prepareSpeech();
    else if (speak) this.speak();
  }

  // Make audio ahead of time so it starts without a delay.
  prepareSpeech() {
    if (!this.voiceOn) return;
    for (const { text, lang } of this.nextLines()) this.manager.speech.clip(text, lang);
  }

  // Send the audio to the host. An intro stays up until it has been read.
  async speak() {
    const line = this.spokenLine();
    if (!this.voiceOn || !line) return;
    const run = ++this.speakRun;
    const { turn } = this;
    const clip = await this.manager.speech.clip(line.text, line.lang);
    // The host may have skipped, muted or left while the audio was being made.
    if (!clip || run !== this.speakRun || turn !== this.turn || !this.hostSocket) return;
    if (this.state === 'intro') this.scheduleIntroEnd(Math.max(this.introStart + this.introLength, Date.now() + clip.ms + SPEECH_TAIL_MS));
    this.emitHost('game:speak', { wav: clip.wav });
  }

  scheduleIntroEnd(at) {
    this.clearTimer();
    this.introEndsAt = at;
    const left = Math.max(0, at - Date.now());
    this.timer = setTimeout(() => this.introDone(), left);
    this.emitHost('game:introTime', { introMs: left });
  }

  // ---------- players ----------

  playerList() {
    return [...this.players.values()].map((p) => ({ id: p.id, name: p.name, connected: p.connected }));
  }

  broadcastLobby() {
    this.emitHost('lobby:players', { players: this.playerList(), locked: this.locked });
  }

  join(socket, { name, playerId }) {
    this.touch();
    if (this.removed.has(playerId)) return { ok: false, error: 'You were removed from the game.' };
    // The same connection asking again means it never got our first reply.
    const own = socket.data.player;
    if (own && own.pin === this.pin) playerId = own.id;
    if (this.parked.has(playerId)) {
      this.players.set(playerId, this.parked.get(playerId));
      this.parked.delete(playerId);
    }
    // Rejoin with an existing identity (page reload, phone went to sleep...)
    if (playerId && this.players.has(playerId)) {
      const p = this.players.get(playerId);
      if (p.socket && p.socket.id !== socket.id) {
        p.socket.emit('player:replaced');
        p.socket.leave(this.playerRoom);
        p.socket.data.player = null;
      }
      p.socket = socket;
      p.connected = true;
      socket.join(this.playerRoom);
      socket.data.player = { pin: this.pin, id: p.id };
      this.broadcastLobby();
      this.checkAllDone(); // they may be all we were waiting for
      return { ok: true, playerId: p.id, name: p.name, state: { ...this.playerState(p), hostAway: this.hostAway } };
    }

    if (this.state === 'podium') return { ok: false, error: 'This game has finished.' };
    if (this.locked) return { ok: false, error: 'This game is locked by the host.' };
    const n = cleanName(name);
    if (!n) return { ok: false, error: 'Please enter a nickname.' };
    const holder = [...this.players.values()].find((p) => p.name.toLowerCase() === n.toLowerCase());
    if (holder) {
      // Someone who left the lobby may come back in another browser, where
      // their saved identity is missing.
      if (!this.abandoned(holder)) return { ok: false, error: 'That nickname is taken. Pick another one.' };
      this.players.delete(holder.id);
    }
    if (this.players.size >= MAX_PLAYERS) {
      const gone = [...this.players.values()].find((p) => this.abandoned(p));
      if (!gone) return { ok: false, error: 'This game is full.' };
      this.players.delete(gone.id);
    }

    const p = {
      id: token(),
      name: n,
      score: 0,
      streak: 0,
      correctCount: 0,
      votes: 0,
      seat: this.seats++, // join order, used to spread the ballots evenly
      lastPoints: 0,
      lastCorrect: null,
      socket,
      connected: true,
    };
    this.players.set(p.id, p);
    socket.join(this.playerRoom);
    socket.data.player = { pin: this.pin, id: p.id };
    this.broadcastLobby();
    return { ok: true, playerId: p.id, name: p.name, state: { ...this.playerState(p), hostAway: this.hostAway } };
  }

  // Away from the lobby long enough to give up the nickname or a scarce seat.
  abandoned(p) {
    return this.state === 'lobby' && !p.connected && Date.now() - p.goneAt > NAME_HOLD_MS;
  }

  leave(socket, ref = socket.data.player) {
    if (!ref) return;
    socket.leave(this.playerRoom);
    const p = this.players.get(ref.id);
    if (p && p.socket && p.socket.id === socket.id) {
      p.connected = false;
      p.goneAt = Date.now();
      p.socket = null;
      // The seat is kept, also in the lobby: phones drop off when the screen
      // locks. The host sees who is away and can remove them.
      this.broadcastLobby();
      this.checkAllDone();
    }
  }

  kick(playerId) {
    const p = this.players.get(playerId);
    if (!p) return;
    if (p.socket) {
      p.socket.emit('player:kicked');
      p.socket.leave(this.playerRoom);
      p.socket.data.player = null;
    }
    this.removed.add(playerId);
    this.players.delete(playerId);
    this.answers.delete(playerId);
    this.votes.delete(playerId);
    this.broadcastLobby();
    if (this.state === 'vote') this.withdrawEntry(playerId);
    this.checkAllDone();
  }

  // ---------- flow ----------

  start() {
    if (this.state !== 'lobby') return { ok: false, error: 'Game already started' };
    if (this.activePlayerCount() < this.minPlayers) return { ok: false, error: `Wait for at least ${this.minPlayers} player${this.minPlayers === 1 ? '' : 's'}` };
    this.locked = true;
    // Whoever is away may be back in a moment or gone for good. They only count
    // as players once they return, so the scoreboard has no ghosts.
    for (const p of [...this.players.values()].filter((x) => !x.connected)) {
      this.parked.set(p.id, p);
      this.players.delete(p.id);
    }
    this.nextQuestion();
    return { ok: true };
  }

  // Host pressed "next": move to the next logical screen. `turn` is the screen
  // it was pressed on, so a late press can't skip a screen that just opened.
  next(turn) {
    this.touch();
    if (turn !== undefined && turn !== this.turn) return;
    switch (this.state) {
      case 'intro':
        this.dealAnswers();
        break;
      case 'dealing':
        this.openQuestion(); // skip the rest of the animation
        break;
      case 'question':
        this.closeQuestion(); // skip remaining time
        break;
      case 'vote':
        this.reveal();
        break;
      case 'reveal':
        if (this.qIndex >= this.total - 1) this.podium();
        else this.leaderboard();
        break;
      case 'leaderboard':
        this.nextQuestion();
        break;
      default:
        break;
    }
  }

  nextQuestion() {
    this.clearTimer();
    this.qIndex += 1;
    if (this.qIndex >= this.total) return this.podium();
    this.state = 'intro';
    this.answers = new Map();
    this.closing = false;
    this.entries = [];
    this.votes = new Map();
    const payload = { ...this.basePayload(), introMs: INTRO_MS };
    this.emitHost('game:intro', payload);
    this.io.to(this.playerRoom).emit('game:intro', payload);
    this.introStart = Date.now();
    this.scheduleIntroEnd(this.introStart + INTRO_MS);
    this.speak();
  }

  // Show the answers one by one on the host screen. Players can't answer yet,
  // and their phones don't get the answers until the clock starts.
  dealAnswers() {
    if (isCreative(this.question)) return this.openQuestion(); // no answers to show
    this.clearTimer();
    this.state = 'dealing';
    this.dealStart = Date.now();
    this.emitHost('game:dealing', this.dealPayload());
    this.io.to(this.playerRoom).emit('game:dealing', this.basePayload());
    const n = this.question.answers.length;
    this.timer = setTimeout(() => this.openQuestion(), DEAL_LEAD_MS + n * dealStepMs(n) + DEAL_TAIL_MS);
  }

  dealPayload() {
    const { answers, timeLimit, correct } = this.question;
    return {
      ...this.basePayload(),
      answers,
      timeLimit,
      multi: correct.length > 1,
      leadMs: DEAL_LEAD_MS,
      stepMs: dealStepMs(answers.length),
      elapsedMs: Date.now() - this.dealStart,
    };
  }

  // What every screen about the current question needs.
  basePayload() {
    const q = this.question;
    return {
      turn: this.turn,
      index: this.qIndex,
      total: this.total,
      type: isCreative(q) ? q.type : 'choice',
      question: q.question,
      image: q.image,
      points: q.points,
    };
  }

  questionPayload() {
    const q = this.question;
    return {
      ...this.basePayload(),
      ...(isCreative(q) ? {} : { answers: q.answers, multi: q.correct.length > 1 }),
      timeLimit: q.timeLimit,
      endsAt: this.questionStart + q.timeLimit * 1000,
      serverNow: Date.now(),
    };
  }

  openQuestion() {
    this.clearTimer();
    this.state = 'question';
    this.questionStart = Date.now();
    const q = this.question;
    const base = this.questionPayload();
    this.emitHost('game:question', { ...base, answered: 0, playerCount: this.activePlayerCount() });
    this.io.to(this.playerRoom).emit('game:question', base);
    this.timer = setTimeout(() => this.closeQuestion(), q.timeLimit * 1000 + 300);
    this.prepareSpeech();
  }

  // Time is up (or the host skipped ahead).
  closeQuestion() {
    if (this.state !== 'question' || this.closing) return;
    if (!isCreative(this.question)) return this.reveal();
    // Ask phones to hand in whatever has been written or drawn so far.
    this.clearTimer();
    this.closing = true;
    this.io.to(this.playerRoom).emit('game:timeup');
    this.timer = setTimeout(() => this.startVote(), COLLECT_MS);
  }

  // Only players currently connected are waited for before revealing early.
  activePlayerCount() {
    let n = 0;
    for (const p of this.players.values()) if (p.connected) n += 1;
    return n;
  }

  answer(playerId, data) {
    if (this.state !== 'question') return { ok: false, error: 'Too late!' };
    const p = this.players.get(playerId);
    if (!p) return { ok: false, error: 'Unknown player' };
    if (this.answers.has(playerId)) return { ok: false, error: 'Already answered' };
    const q = this.question;
    const ms = Date.now() - this.questionStart;
    let answer;
    if (isCreative(q)) {
      answer = cleanAnswer(q, data);
      if (answer.error) return { ok: false, error: answer.error };
    } else {
      const c = data.choice;
      if (!Number.isInteger(c) || c < 0 || c >= q.answers.length) return { ok: false, error: 'Invalid answer' };
      if (ms > q.timeLimit * 1000 + 500) return { ok: false, error: 'Too late!' };
      answer = { choice: c, ms };
    }
    this.answers.set(playerId, answer);
    this.touch();
    this.emitHost('game:answered', { answered: this.answers.size, playerCount: this.activePlayerCount() });
    this.checkAllDone();
    return { ok: true };
  }

  // Milliseconds left to wait for a player who may just be reloading.
  graceLeft(p) {
    return p.connected ? 0 : Math.max(0, (p.goneAt || 0) + REJOIN_GRACE_MS - Date.now());
  }

  // Move on early once every connected player has answered (or voted).
  checkAllDone() {
    if (this.state !== 'question' && this.state !== 'vote') return;
    const done = this.state === 'vote' ? this.votes : this.answers;
    this.moveOnEarly([...this.players.values()], (p) => done.has(p.id), () => {
      if (this.state === 'question' && isCreative(this.question)) this.startVote();
      else this.reveal();
    });
  }

  // Calls then() once nobody in `players` is left to wait for. The step's own
  // time limit keeps running, so this can only ever shorten it.
  moveOnEarly(players, isDone, then) {
    clearTimeout(this.earlyTimer);
    const missing = players.filter((p) => !isDone(p));
    if (!players.length || missing.some((p) => p.connected)) return;
    // Everyone is gone: leave it to the time limit, so they can all come back.
    if (missing.length && !this.activePlayerCount()) return;
    // at least a tiny pause, so the last tap registers visually
    const wait = Math.max(400, ...missing.map((p) => this.graceLeft(p)));
    this.earlyTimer = setTimeout(() => {
      // someone who came back in the meantime gets to finish
      if (!missing.some((p) => p.connected)) then();
    }, wait);
  }

  // ---------- voting (creative questions) ----------

  startVote() {
    if (this.state !== 'question') return;
    this.clearTimer();
    this.entries = shuffle([...this.answers].map(([playerId, a]) => ({ playerId, text: a.text, items: a.items, drawing: a.drawing, votes: 0, points: 0 })));
    this.entries.forEach((e, i) => { e.id = i; });
    if (this.entries.length < 2) return this.reveal(); // nothing to choose between
    this.state = 'vote';
    this.voteSeconds = 15 + 3 * Math.min(MAX_BALLOT, this.entries.length);
    this.voteEndsAt = Date.now() + this.voteSeconds * 1000;
    this.sendVote();
    this.timer = setTimeout(() => this.reveal(), this.voteSeconds * 1000 + 300);
  }

  votePayload(entries) {
    return {
      ...this.basePayload(),
      // no names: voting is anonymous until the reveal
      entries: entries.map((e) => ({ id: e.id, text: e.text, items: e.items, drawing: e.drawing })),
      timeLimit: this.voteSeconds,
      endsAt: this.voteEndsAt,
      serverNow: Date.now(),
    };
  }

  hostVotePayload() {
    return { ...this.votePayload(this.entries), voted: this.votes.size };
  }

  sendVote() {
    this.emitHost('game:vote', this.hostVotePayload());
    for (const p of this.players.values()) {
      if (p.socket && !this.votes.has(p.id)) p.socket.emit('game:vote', this.votePayload(this.ballot(p)));
    }
  }

  // The answers a player can vote for: never their own, and at most MAX_BALLOT.
  // Each player starts at a different point in the list, so in big games every
  // answer is shown to about as many voters.
  ballot(p) {
    const n = this.entries.length;
    const start = n ? p.seat % n : 0;
    return [...this.entries.slice(start), ...this.entries.slice(0, start)]
      .filter((e) => e.playerId !== p.id)
      .slice(0, MAX_BALLOT);
  }

  vote(playerId, entryId) {
    if (this.state !== 'vote') return { ok: false, error: 'Too late!' };
    const p = this.players.get(playerId);
    if (!p) return { ok: false, error: 'Unknown player' };
    if (this.votes.has(playerId)) return { ok: false, error: 'Already voted' };
    if (!this.ballot(p).some((e) => e.id === entryId)) return { ok: false, error: 'Invalid vote' };
    this.votes.set(playerId, entryId);
    this.touch();
    this.emitHost('game:answered', { answered: this.votes.size, playerCount: this.activePlayerCount() });
    this.checkAllDone();
    return { ok: true };
  }

  // A player was removed during the vote: drop their answer and free up the
  // votes it had received.
  withdrawEntry(playerId) {
    const entry = this.entries.find((e) => e.playerId === playerId);
    if (!entry) return;
    this.entries = this.entries.filter((e) => e !== entry);
    for (const [voter, id] of this.votes) if (id === entry.id) this.votes.delete(voter);
    if (this.entries.length < 2) this.reveal();
    else this.sendVote();
  }

  // The favourite gets full points, the rest in proportion to their votes.
  // Streaks are about knowing the answer, so they are left alone here.
  scoreVotes() {
    const q = this.question;
    for (const id of this.votes.values()) {
      const e = this.entries.find((x) => x.id === id);
      if (e) e.votes += 1;
    }
    const best = Math.max(0, ...this.entries.map((e) => e.votes));
    for (const p of this.players.values()) {
      const e = this.entries.find((x) => x.playerId === p.id);
      p.lastCorrect = null;
      p.lastAnswered = !!e;
      p.lastVotes = e ? e.votes : 0;
      p.lastPoints = 0;
      p.lastFavourite = false;
      if (!e) continue;
      e.name = p.name;
      // A lone answer wins by default.
      const share = this.entries.length === 1 ? 1 : best ? e.votes / best : 0;
      e.points = Math.round(1000 * share) * q.points;
      e.favourite = share === 1;
      p.lastFavourite = e.favourite;
      p.lastPoints = e.points;
      p.votes += e.votes;
      p.score += e.points;
    }
    this.entries.sort((a, b) => b.votes - a.votes);
  }

  // ---------- scores ----------

  scoreQuestion() {
    const q = this.question;
    const limitMs = q.timeLimit * 1000;
    for (const p of this.players.values()) {
      const a = this.answers.get(p.id);
      const correct = !!a && q.correct.includes(a.choice);
      let pts = 0;
      if (correct) {
        p.streak += 1;
        p.correctCount += 1;
        if (q.points > 0) {
          // 1000 for an instant answer, down to 500 at the buzzer.
          const speed = Math.min(1, Math.max(0, a.ms / limitMs));
          pts = Math.round(1000 * (1 - speed / 2)) * q.points;
          // small streak bonus starting on the 2nd correct answer in a row
          pts += Math.min(500, Math.max(0, p.streak - 1) * 100);
        }
      } else {
        p.streak = 0;
      }
      p.lastPoints = pts;
      p.lastCorrect = correct;
      p.lastAnswered = !!a;
      p.score += pts;
    }
  }

  // Players with the same score share a rank (1, 2, 2, 4).
  ranking() {
    let rank = 0;
    return [...this.players.values()]
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      .map((p, i, all) => {
        if (i === 0 || p.score < all[i - 1].score) rank = i + 1;
        return { id: p.id, name: p.name, score: p.score, rank, streak: p.streak, lastPoints: p.lastPoints, correctCount: p.correctCount, votes: p.votes };
      });
  }

  reveal() {
    if (this.state !== 'question' && this.state !== 'vote') return;
    this.clearTimer();
    this.state = 'reveal';
    if (isCreative(this.question)) this.scoreVotes();
    else this.scoreQuestion();
    this.emitReveal();
    this.sendPersonal(this.ranking(), 'game:result');
  }

  emitReveal() {
    const q = this.question;
    const base = { ...this.basePayload(), isLast: this.qIndex >= this.total - 1 };
    if (isCreative(q)) {
      this.emitHost('game:votereveal', {
        ...base,
        entries: this.entries.map(({ name, text, items, drawing, votes, points, favourite }) => ({ name, text, items, drawing, votes, points, favourite })),
      });
      return;
    }
    const counts = q.answers.map(() => 0);
    for (const a of this.answers.values()) counts[a.choice] += 1;
    this.emitHost('game:reveal', {
      ...base,
      answers: q.answers,
      correct: q.correct,
      counts,
      answered: this.answers.size,
      playerCount: this.players.size,
    });
  }

  place(ranking, r) {
    // the closest player with a higher score (r.rank - 1 players have one)
    const ahead = r.rank > 1 ? ranking[r.rank - 2] : null;
    return {
      rank: r.rank,
      playerCount: ranking.length,
      ahead: ahead ? { name: ahead.name, gap: ahead.score - r.score } : null,
    };
  }

  // Each player gets their own view: correct?, points, rank, who is ahead.
  sendPersonal(ranking, event) {
    ranking.forEach((r) => {
      const p = this.players.get(r.id);
      if (p && p.socket) p.socket.emit(event, this.personalPayload(p, ranking, r));
    });
  }

  personalPayload(p, ranking, r) {
    const q = this.question;
    const creative = isCreative(q);
    return {
      index: this.qIndex,
      total: this.total,
      creative,
      votes: creative ? p.lastVotes : 0,
      favourite: creative && p.lastFavourite,
      correct: p.lastCorrect,
      answered: p.lastAnswered,
      points: p.lastPoints,
      score: p.score,
      streak: p.streak,
      ...this.place(ranking, r),
      correctAnswers: q && q.correct ? q.correct.map((c) => q.answers[c]) : [],
    };
  }

  // The result or leaderboard screen for one player.
  personalScreen(p, event) {
    const ranking = this.ranking();
    return { event, data: this.personalPayload(p, ranking, ranking.find((r) => r.id === p.id)) };
  }

  leaderboard() {
    this.clearTimer();
    this.state = 'leaderboard';
    const ranking = this.ranking();
    this.emitHost('game:leaderboard', {
      index: this.qIndex,
      total: this.total,
      top: ranking.slice(0, 5),
      playerCount: ranking.length,
    });
    this.sendPersonal(ranking, 'game:standing');
  }

  podium() {
    this.clearTimer();
    this.state = 'podium';
    this.setHostAway(false); // can be reached on a timer; nothing left to wait for
    const board = this.scoreboard();
    this.emitHost('game:podium', board);
    for (const p of this.players.values()) {
      if (p.socket) p.socket.emit('game:podium', { ...board, name: p.name });
    }
  }

  // The complete final standings, sent to the host and to every player.
  scoreboard() {
    const creative = this.quiz.questions.filter(isCreative).length;
    return {
      board: this.ranking().map(({ name, score, rank, correctCount, votes }) => ({ name, score, rank, correctCount, votes })),
      choiceTotal: this.quiz.questions.length - creative,
      votesLabel: creative ? ['vote', 'votes'] : null,
    };
  }

  end() {
    this.clearTimer();
    clearTimeout(this.awayTimer);
    this.io.to(this.playerRoom).emit('game:ended');
    this.emitHost('game:ended');
    for (const p of this.players.values()) if (p.socket) p.socket.data.player = null;
    this.manager.games.delete(this.pin);
  }

  // Full snapshot for a (re)connecting host.
  hostState() {
    const base = {
      pin: this.pin,
      quizTitle: this.quiz.title,
      mode: this.quiz.mode || 'quiz',
      game: this.quiz.mode === 'party' ? this.quiz.game || 'duel' : null,
      minPlayers: this.minPlayers,
      state: this.state,
      players: this.playerList(),
      locked: this.locked,
      total: this.total,
      index: this.qIndex,
    };
    return base;
  }

  playerBase(p) {
    return { state: this.state, turn: this.turn, index: this.qIndex, total: this.total, quizTitle: this.quiz.title, score: p.score, name: p.name };
  }

  // Snapshot for a (re)connecting player so their screen matches the game.
  playerState(p) {
    const s = this.playerBase(p);
    if (this.state === 'intro') {
      s.screen = { event: 'game:intro', data: this.basePayload() };
    } else if (this.state === 'dealing') {
      s.screen = { event: 'game:dealing', data: this.basePayload() };
    } else if (this.state === 'question') {
      s.question = this.questionPayload();
      s.answered = this.answers.has(p.id);
      s.choice = this.answers.get(p.id)?.choice;
    } else if (this.state === 'vote') {
      s.vote = this.votePayload(this.ballot(p));
      s.voted = this.votes.has(p.id);
    } else if (this.state === 'reveal') {
      s.screen = this.personalScreen(p, 'game:result');
    } else if (this.state === 'leaderboard') {
      s.screen = this.personalScreen(p, 'game:standing');
    } else if (this.state === 'podium') {
      s.podium = { ...this.scoreboard(), name: p.name };
    }
    return s;
  }

  // Re-sends whatever screen is current (used after host reconnect).
  replayForHost() {
    switch (this.state) {
      case 'lobby':
        this.broadcastLobby();
        break;
      case 'intro':
        this.emitHost('game:intro', { ...this.basePayload(), introMs: Math.max(0, this.introEndsAt - Date.now()) });
        break;
      case 'dealing':
        this.emitHost('game:dealing', this.dealPayload());
        break;
      case 'question':
        this.emitHost('game:question', { ...this.questionPayload(), answered: this.answers.size, playerCount: this.activePlayerCount() });
        break;
      case 'vote':
        this.emitHost('game:vote', this.hostVotePayload());
        break;
      case 'reveal':
        this.emitReveal();
        break;
      case 'leaderboard':
        this.emitHost('game:leaderboard', { index: this.qIndex, total: this.total, top: this.ranking().slice(0, 5), playerCount: this.players.size });
        break;
      case 'podium':
        this.emitHost('game:podium', this.scoreboard());
        break;
      default:
        break;
    }
  }
}

const SILENT = { clip: async () => null };

class GameManager {
  constructor(io, speech = SILENT) {
    this.io = io;
    this.speech = speech;
    this.games = new Map();
    setInterval(() => this.sweep(), 60 * 1000).unref();
  }

  newPin() {
    for (let i = 0; i < 1000; i++) {
      const pin = String(crypto.randomInt(100000, 1000000));
      if (!this.games.has(pin)) return pin;
    }
    throw new Error('Could not allocate a game PIN');
  }

  create(quiz) {
    const pin = this.newPin();
    // required here because party.js builds on Game
    const Type = quiz.mode === 'party' ? require('./party').PartyGame : Game;
    const g = new Type(this, pin, quiz);
    this.games.set(pin, g);
    return g;
  }

  get(pin) {
    if (typeof pin !== 'string' && typeof pin !== 'number') return undefined;
    return this.games.get(String(pin || '').replace(/\D/g, ''));
  }

  sweep() {
    const now = Date.now();
    for (const g of this.games.values()) {
      const hostGone = !g.hostSocket && g.hostGoneAt && now - g.hostGoneAt > HOST_GRACE_MS;
      if (hostGone || now - g.lastActivity > IDLE_MS) g.end();
    }
  }
}

module.exports = { Game, GameManager, shuffle };
