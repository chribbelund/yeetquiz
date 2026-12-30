'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { GameManager } = require('../lib/game');

const LIMIT_S = 20;
const quiz = {
  title: 'T',
  questions: [1, 2].map((n) => ({ question: `Q${n}`, answers: ['a', 'b'], correct: [0], timeLimit: LIMIT_S, points: 1 })),
};

let nextSocket = 0;
function fakeSocket() {
  return { id: `s${++nextSocket}`, data: {}, join() {}, leave() {}, emit() {} };
}

// Starts a game with the given players and opens the first question.
function setup(t, names, played = quiz) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const io = { to: () => ({ emit() {} }) };
  const game = new GameManager(io).create(played);
  const players = names.map((name) => {
    const socket = fakeSocket();
    const { playerId } = game.join(socket, { name });
    return { id: playerId, socket };
  });
  game.start();
  while (game.state !== 'question' && game.state !== 'write' && game.state !== 'vote') game.next(); // skip the intro and the answer reveal
  return { game, players, tick: (ms) => t.mock.timers.tick(ms) };
}

function rejoin(game, player) {
  player.socket = fakeSocket();
  return game.join(player.socket, { playerId: player.id });
}

test('a player who answered and left does not cut off someone still answering', (t) => {
  const { game, players: [a, b], tick } = setup(t, ['A', 'B']);
  game.answer(a.id, { choice: 0 });
  game.leave(a.socket);
  tick(15000);
  assert.equal(game.state, 'question');
  assert.equal(game.answer(b.id, { choice: 0 }).ok, true);
  tick(400);
  assert.equal(game.state, 'reveal');
});

test('reloading as the last to answer keeps the question open and the streak alive', (t) => {
  const { game, players: [a, b], tick } = setup(t, ['A', 'B']);
  game.players.get(b.id).streak = 3;
  game.answer(a.id, { choice: 0 });
  game.leave(b.socket);
  tick(2000);
  assert.equal(game.state, 'question');
  const res = rejoin(game, b);
  assert.equal(res.state.answered, false);
  tick(10000); // back, so no longer on the reload grace
  assert.equal(game.state, 'question');
  assert.equal(game.answer(b.id, { choice: 0 }).ok, true);
  tick(400);
  assert.equal(game.state, 'reveal');
  assert.equal(game.players.get(b.id).streak, 4);
  assert.ok(game.players.get(b.id).score > 0);
});

test('a player who leaves for good is only waited for briefly', (t) => {
  const { game, players: [a, b], tick } = setup(t, ['A', 'B']);
  game.answer(a.id, { choice: 0 });
  game.leave(b.socket);
  tick(6000);
  assert.equal(game.state, 'reveal');

  // Next question: B has been gone a while, so there is no wait at all.
  game.next(); // leaderboard
  game.next(); // intro
  game.next(); // answers being dealt
  game.next();
  assert.equal(game.state, 'question');
  game.answer(a.id, { choice: 0 });
  tick(400);
  assert.equal(game.state, 'reveal');
});

test('the question ends early once everyone has answered', (t) => {
  const { game, players: [a, b], tick } = setup(t, ['A', 'B']);
  game.answer(a.id, { choice: 0 });
  tick(5000);
  assert.equal(game.state, 'question');
  game.answer(b.id, { choice: 1 });
  tick(400);
  assert.equal(game.state, 'reveal');
});

test('the time limit still applies when everyone is gone or the last player leaves late', (t) => {
  const { game, players: [a, b], tick } = setup(t, ['A', 'B']);
  game.leave(a.socket);
  game.leave(b.socket);
  tick(LIMIT_S * 1000 - 1000);
  assert.equal(game.state, 'question');
  rejoin(game, a);
  game.answer(a.id, { choice: 0 });
  rejoin(game, b);
  game.leave(b.socket); // grace would outlast the time limit
  tick(1300);
  assert.equal(game.state, 'reveal');
});

const creativeQuiz = {
  title: 'C',
  questions: [{ type: 'freetext', question: 'Q', timeLimit: LIMIT_S, points: 1 }],
};
const bluffQuiz = {
  title: 'B',
  mode: 'party',
  game: 'bluff',
  questions: [{ question: 'Q', answer: 'truth', decoys: ['x', 'y', 'z'], timeLimit: LIMIT_S, points: 1 }],
};

test('voting waits for a player who is reloading', (t) => {
  const { game, players: [a, b, c], tick } = setup(t, ['A', 'B', 'C'], creativeQuiz);
  for (const p of [a, b, c]) assert.equal(game.answer(p.id, { text: `by ${p.id}` }).ok, true);
  tick(400);
  assert.equal(game.state, 'vote');
  const voteFor = (p) => game.vote(p.id, game.ballot(game.players.get(p.id))[0].id);
  voteFor(a);
  voteFor(b);
  game.leave(c.socket);
  tick(2000);
  assert.equal(game.state, 'vote');
  rejoin(game, c);
  tick(10000);
  assert.equal(game.state, 'vote');
  assert.equal(voteFor(c).ok, true);
  tick(400);
  assert.equal(game.state, 'reveal');
});

test('party games wait for a reload while writing and voting, but not for long', (t) => {
  const { game, players: [a, b], tick } = setup(t, ['A', 'B'], bluffQuiz);
  assert.equal(game.state, 'write');
  game.answer(a.id, { task: 0, text: 'lie a' });
  game.leave(b.socket);
  tick(2000);
  rejoin(game, b);
  tick(10000);
  assert.equal(game.state, 'write');
  assert.equal(game.answer(b.id, { task: 0, text: 'lie b' }).ok, true);
  tick(400);
  assert.equal(game.state, 'vote');
  assert.equal(game.vote(a.id, game.ballotOf(a.id)[0].id).ok, true);
  game.leave(b.socket);
  tick(3000);
  assert.equal(game.state, 'vote');
  tick(3000);
  assert.equal(game.state, 'result');
});

// Plays a three player duel up to its first vote, whose only voter just dropped.
function duelWithVoterGone(t) {
  const { game, players, tick } = setup(t, ['A', 'B', 'C'], {
    title: 'D', mode: 'party', game: 'duel', rounds: 1,
    questions: [{ type: 'freetext', question: 'Q', timeLimit: LIMIT_S, points: 1 }],
  });
  // The one without a task in the first duel is its only voter.
  const voter = players.find((p) => !game.openTasks(p.id).some((task) => task.id === 0));
  for (const p of players) {
    for (const task of game.openTasks(p.id)) game.answer(p.id, { task: task.id, text: `by ${p.id}` });
  }
  game.leave(voter.socket);
  tick(400);
  assert.equal(game.state, 'vote');
  return { game, voter, tick };
}

test('a party vote is not skipped because its only voter is reloading', (t) => {
  const { game, voter, tick } = duelWithVoterGone(t);
  rejoin(game, voter);
  tick(8000);
  assert.equal(game.state, 'vote');
  assert.equal(game.vote(voter.id, 0).ok, true);
  tick(400);
  assert.equal(game.state, 'result');
});

test('a party vote does not stall when its only voter is gone for good', (t) => {
  const { game, tick } = duelWithVoterGone(t);
  tick(5000);
  assert.equal(game.state, 'result');
});

test('the question still ends early when the last one present reloads after answering', (t) => {
  const { game, players: [a, b], tick } = setup(t, ['A', 'B']);
  game.answer(a.id, { choice: 0 });
  game.leave(b.socket);
  tick(1000);
  game.leave(a.socket);
  tick(1000);
  rejoin(game, a);
  tick(4000);
  assert.equal(game.state, 'reveal');
});
