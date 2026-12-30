'use strict';

// Live game engine. Everything lives in memory: games are short-lived and
// only quizzes need to survive a restart.

const crypto = require('crypto');
const { quizLanguage } = require('./speech');

const INTRO_MS = 4000; // "get ready" screen showing the question before answers open
const SPEECH_TAIL_MS = 900; // pause between the question being read out and answers opening
const MAX_PLAYERS = 300;
const HOST_GRACE_MS = 15 * 60 * 1000; // keep a game this long after the host disconnects
const IDLE_MS = 3 * 60 * 60 * 1000; // drop any game idle this long

function token() {
  return crypto.randomBytes(16).toString('hex');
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
    this.hostGoneAt = null;
    this.players = new Map(); // playerId -> player
    this.state = 'lobby'; // lobby | intro | question | reveal | leaderboard | podium
    this.qIndex = -1;
    this.questionStart = 0;
    this.answers = new Map(); // playerId -> { choice, ms } for current question
    this.timer = null;
    this.voiceOn = false; // host wants questions read aloud (off when muted)
    this.lang = quizLanguage(quiz);
    this.introStart = 0;
    this.introEndsAt = 0;
    this.locked = false; // when true, no new players can join
    this.touch();
  }

  get room() { return `game:${this.pin}`; }
  get playerRoom() { return `game:${this.pin}:players`; }
  get question() { return this.quiz.questions[this.qIndex]; }

  touch() { this.lastActivity = Date.now(); }

  clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // ---------- host ----------

  attachHost(socket) {
    if (this.hostSocket && this.hostSocket.id !== socket.id) {
      this.hostSocket.emit('host:replaced');
      this.hostSocket.leave(this.room);
    }
    this.hostSocket = socket;
    this.hostGoneAt = null;
    socket.join(this.room);
    socket.data.hostPin = this.pin;
    this.touch();
  }

  detachHost(socket) {
    if (this.hostSocket && this.hostSocket.id === socket.id) {
      this.hostSocket = null;
      this.hostGoneAt = Date.now();
    }
  }

  emitHost(event, payload) {
    if (this.hostSocket) this.hostSocket.emit(event, payload);
  }

  // ---------- reading aloud (host screen only) ----------

  setVoice(on) {
    this.voiceOn = !!on;
    if (this.voiceOn) {
      if (this.state === 'intro') this.speakQuestion();
      else this.prepareSpeech();
    } else if (this.state === 'intro') {
      // Muted halfway: no need to wait for the voice any more.
      this.scheduleOpen(Math.max(this.introStart + INTRO_MS, Date.now() + 500));
    }
  }

  // Make the next question's audio ahead of time so it starts without a delay.
  prepareSpeech() {
    const next = this.quiz.questions[this.qIndex + 1];
    if (this.voiceOn && next) this.manager.speech.clip(next.question, this.lang);
  }

  // Send the audio to the host and keep answers closed until it has been read.
  async speakQuestion() {
    if (!this.voiceOn) return;
    const index = this.qIndex;
    const clip = await this.manager.speech.clip(this.question.question, this.lang);
    // The host may have skipped, muted or left while the audio was being made.
    if (!clip || !this.voiceOn || !this.hostSocket || this.state !== 'intro' || this.qIndex !== index) return;
    this.scheduleOpen(Math.max(this.introEndsAt, Date.now() + clip.ms + SPEECH_TAIL_MS));
    this.emitHost('game:speak', { index, wav: clip.wav });
  }

  scheduleOpen(at) {
    this.clearTimer();
    this.introEndsAt = at;
    const left = Math.max(0, at - Date.now());
    this.timer = setTimeout(() => this.openQuestion(), left);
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
    // Rejoin with an existing identity (page reload, phone went to sleep...)
    if (playerId && this.players.has(playerId)) {
      const p = this.players.get(playerId);
      if (p.socket && p.socket.id !== socket.id) p.socket.emit('player:replaced');
      p.socket = socket;
      p.connected = true;
      socket.join(this.playerRoom);
      socket.data.player = { pin: this.pin, id: p.id };
      this.broadcastLobby();
      return { ok: true, playerId: p.id, name: p.name, state: this.playerState(p) };
    }

    if (this.state === 'podium') return { ok: false, error: 'This game has finished.' };
    if (this.locked) return { ok: false, error: 'This game is locked by the host.' };
    if (this.players.size >= MAX_PLAYERS) return { ok: false, error: 'This game is full.' };

    const n = cleanName(name);
    if (!n) return { ok: false, error: 'Please enter a nickname.' };
    const taken = [...this.players.values()].some((p) => p.name.toLowerCase() === n.toLowerCase());
    if (taken) return { ok: false, error: 'That nickname is taken. Pick another one.' };

    const p = {
      id: token(),
      name: n,
      score: 0,
      streak: 0,
      correctCount: 0,
      lastPoints: 0,
      lastCorrect: null,
      socket,
      connected: true,
    };
    this.players.set(p.id, p);
    socket.join(this.playerRoom);
    socket.data.player = { pin: this.pin, id: p.id };
    this.broadcastLobby();
    return { ok: true, playerId: p.id, name: p.name, state: this.playerState(p) };
  }

  leave(socket) {
    const ref = socket.data.player;
    if (!ref) return;
    const p = this.players.get(ref.id);
    if (p && p.socket && p.socket.id === socket.id) {
      p.connected = false;
      p.socket = null;
      // In the lobby a disconnect means "left"; once the game runs we keep
      // their score so they can come back.
      if (this.state === 'lobby') this.players.delete(p.id);
      this.broadcastLobby();
      if (this.state === 'question') this.checkAllAnswered();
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
    this.players.delete(playerId);
    this.answers.delete(playerId);
    this.broadcastLobby();
    if (this.state === 'question') this.checkAllAnswered();
  }

  // ---------- flow ----------

  start() {
    if (this.state !== 'lobby') return { ok: false, error: 'Game already started' };
    if (!this.players.size) return { ok: false, error: 'Wait for at least one player' };
    this.locked = true;
    this.nextQuestion();
    return { ok: true };
  }

  // Host pressed "next": move to the next logical screen.
  next() {
    this.touch();
    switch (this.state) {
      case 'intro':
        this.clearTimer();
        this.openQuestion();
        break;
      case 'question':
        this.reveal(); // skip remaining time
        break;
      case 'reveal':
        if (this.qIndex >= this.quiz.questions.length - 1) this.podium();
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
    if (this.qIndex >= this.quiz.questions.length) return this.podium();
    this.state = 'intro';
    this.answers = new Map();
    const q = this.question;
    const payload = {
      index: this.qIndex,
      total: this.quiz.questions.length,
      question: q.question,
      image: q.image,
      points: q.points,
      introMs: INTRO_MS,
    };
    this.emitHost('game:intro', payload);
    this.io.to(this.playerRoom).emit('game:intro', payload);
    this.introStart = Date.now();
    this.scheduleOpen(this.introStart + INTRO_MS);
    this.speakQuestion();
  }

  openQuestion() {
    this.clearTimer();
    this.state = 'question';
    this.questionStart = Date.now();
    const q = this.question;
    const base = {
      index: this.qIndex,
      total: this.quiz.questions.length,
      question: q.question,
      image: q.image,
      answers: q.answers,
      timeLimit: q.timeLimit,
      points: q.points,
      multi: q.correct.length > 1,
      endsAt: this.questionStart + q.timeLimit * 1000,
      serverNow: Date.now(),
    };
    this.emitHost('game:question', { ...base, answered: 0, playerCount: this.activePlayerCount() });
    this.io.to(this.playerRoom).emit('game:question', base);
    this.timer = setTimeout(() => this.reveal(), q.timeLimit * 1000 + 300);
    this.prepareSpeech();
  }

  // Only players currently connected are waited for before revealing early.
  activePlayerCount() {
    let n = 0;
    for (const p of this.players.values()) if (p.connected) n += 1;
    return n;
  }

  answer(playerId, choice) {
    if (this.state !== 'question') return { ok: false, error: 'Too late!' };
    const p = this.players.get(playerId);
    if (!p) return { ok: false, error: 'Unknown player' };
    if (this.answers.has(playerId)) return { ok: false, error: 'Already answered' };
    const q = this.question;
    const c = Number(choice);
    if (!Number.isInteger(c) || c < 0 || c >= q.answers.length) return { ok: false, error: 'Invalid answer' };
    const ms = Date.now() - this.questionStart;
    if (ms > q.timeLimit * 1000 + 500) return { ok: false, error: 'Too late!' };
    this.answers.set(playerId, { choice: c, ms });
    this.touch();
    this.emitHost('game:answered', { answered: this.answers.size, playerCount: this.activePlayerCount() });
    this.checkAllAnswered();
    return { ok: true };
  }

  checkAllAnswered() {
    if (this.state === 'question' && this.answers.size >= this.activePlayerCount() && this.activePlayerCount() > 0) {
      this.clearTimer();
      // tiny pause so the last tap registers visually
      this.timer = setTimeout(() => this.reveal(), 400);
    }
  }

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

  ranking() {
    return [...this.players.values()]
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      .map((p, i) => ({ id: p.id, name: p.name, score: p.score, rank: i + 1, streak: p.streak, lastPoints: p.lastPoints, correctCount: p.correctCount }));
  }

  reveal() {
    if (this.state !== 'question') return;
    this.clearTimer();
    this.state = 'reveal';
    this.scoreQuestion();
    const q = this.question;
    const counts = q.answers.map(() => 0);
    for (const a of this.answers.values()) counts[a.choice] += 1;
    const ranking = this.ranking();
    this.emitHost('game:reveal', {
      index: this.qIndex,
      total: this.quiz.questions.length,
      question: q.question,
      image: q.image,
      answers: q.answers,
      correct: q.correct,
      counts,
      answered: this.answers.size,
      playerCount: this.players.size,
      isLast: this.qIndex >= this.quiz.questions.length - 1,
    });
    this.sendPersonal(ranking, 'game:result');
  }

  // Each player gets their own view: correct?, points, rank, who is ahead.
  sendPersonal(ranking, event) {
    const q = this.question;
    ranking.forEach((r, i) => {
      const p = this.players.get(r.id);
      if (!p || !p.socket) return;
      const ahead = i > 0 ? ranking[i - 1] : null;
      p.socket.emit(event, {
        correct: p.lastCorrect,
        answered: p.lastAnswered,
        points: p.lastPoints,
        score: p.score,
        streak: p.streak,
        rank: r.rank,
        playerCount: ranking.length,
        ahead: ahead ? { name: ahead.name, gap: ahead.score - p.score } : null,
        correctAnswers: q ? q.correct.map((c) => q.answers[c]) : [],
      });
    });
  }

  leaderboard() {
    this.clearTimer();
    this.state = 'leaderboard';
    const ranking = this.ranking();
    this.emitHost('game:leaderboard', {
      index: this.qIndex,
      total: this.quiz.questions.length,
      top: ranking.slice(0, 5),
      playerCount: ranking.length,
    });
    this.sendPersonal(ranking, 'game:standing');
  }

  podium() {
    this.clearTimer();
    this.state = 'podium';
    const ranking = this.ranking();
    const total = this.quiz.questions.length;
    this.emitHost('game:podium', { top: ranking.slice(0, 10), playerCount: ranking.length, total });
    ranking.forEach((r) => {
      const p = this.players.get(r.id);
      if (p && p.socket) {
        p.socket.emit('game:podium', {
          rank: r.rank, score: r.score, playerCount: ranking.length,
          correctCount: r.correctCount, total, top: ranking.slice(0, 3).map((x) => ({ name: x.name, score: x.score })),
        });
      }
    });
  }

  end() {
    this.clearTimer();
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
      state: this.state,
      players: this.playerList(),
      locked: this.locked,
      total: this.quiz.questions.length,
      index: this.qIndex,
    };
    return base;
  }

  // Snapshot for a (re)connecting player so their screen matches the game.
  playerState(p) {
    const s = { state: this.state, quizTitle: this.quiz.title, score: p.score, name: p.name };
    if (this.state === 'question') {
      const q = this.question;
      s.question = {
        index: this.qIndex, total: this.quiz.questions.length, question: q.question, image: q.image,
        answers: q.answers, timeLimit: q.timeLimit, points: q.points, multi: q.correct.length > 1,
        endsAt: this.questionStart + q.timeLimit * 1000, serverNow: Date.now(),
      };
      s.answered = this.answers.has(p.id);
    }
    return s;
  }

  // Re-sends whatever screen is current (used after host reconnect).
  replayForHost() {
    const q = this.question;
    switch (this.state) {
      case 'lobby':
        this.broadcastLobby();
        break;
      case 'intro':
        this.emitHost('game:intro', {
          index: this.qIndex, total: this.quiz.questions.length, question: q.question, image: q.image,
          points: q.points, introMs: Math.max(0, this.introEndsAt - Date.now()),
        });
        break;
      case 'question':
        this.emitHost('game:question', {
          index: this.qIndex, total: this.quiz.questions.length, question: q.question, image: q.image,
          answers: q.answers, timeLimit: q.timeLimit, points: q.points, multi: q.correct.length > 1,
          endsAt: this.questionStart + q.timeLimit * 1000,
          serverNow: Date.now(), answered: this.answers.size, playerCount: this.activePlayerCount(),
        });
        break;
      case 'reveal': {
        const counts = q.answers.map(() => 0);
        for (const a of this.answers.values()) counts[a.choice] += 1;
        this.emitHost('game:reveal', {
          index: this.qIndex, total: this.quiz.questions.length, question: q.question, image: q.image,
          answers: q.answers, correct: q.correct, counts, answered: this.answers.size,
          playerCount: this.players.size, isLast: this.qIndex >= this.quiz.questions.length - 1,
        });
        break;
      }
      case 'leaderboard':
        this.emitHost('game:leaderboard', { index: this.qIndex, total: this.quiz.questions.length, top: this.ranking().slice(0, 5), playerCount: this.players.size });
        break;
      case 'podium': {
        const r = this.ranking();
        this.emitHost('game:podium', { top: r.slice(0, 10), playerCount: r.length, total: this.quiz.questions.length });
        break;
      }
      default:
        break;
    }
  }
}

class GameManager {
  constructor(io, speech) {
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
    const g = new Game(this, pin, quiz);
    this.games.set(pin, g);
    return g;
  }

  get(pin) {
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

module.exports = { GameManager };
