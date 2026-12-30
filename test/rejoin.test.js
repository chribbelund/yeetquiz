'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { GameManager } = require('../lib/game');

const quiz = {
  title: 'T',
  questions: [1, 2].map((n) => ({ question: `Q${n}`, answers: ['a', 'b'], correct: [0], timeLimit: 20, points: 1 })),
};
const duel = {
  title: 'P', mode: 'party', game: 'duel', rounds: 2,
  questions: [1, 2, 3].map((n) => ({ type: 'freetext', question: `P${n}`, timeLimit: 60, points: 1 })),
};

let nextSocket = 0;
function fakeSocket() {
  return { id: `s${++nextSocket}`, data: {}, join() {}, leave() {}, emit(event, data) { this.last = { event, data }; } };
}

function setup(t, names, played = quiz) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const game = new GameManager({ to: () => ({ emit() {} }) }).create(played);
  const players = names.map((name) => {
    const socket = fakeSocket();
    return { id: game.join(socket, { name }).playerId, name, socket };
  });
  return { game, players, tick: (ms) => t.mock.timers.tick(ms) };
}

function drop(game, player) { game.leave(player.socket); }
function rejoin(game, player) {
  player.socket = fakeSocket();
  return game.join(player.socket, { name: player.name, playerId: player.id });
}

test('a drop in the lobby keeps the seat, also when the lobby is locked', (t) => {
  const { game, players: [a] } = setup(t, ['A', 'B']);
  game.locked = true;
  drop(game, a);
  assert.equal(rejoin(game, a).playerId, a.id);
  assert.equal(game.players.size, 2);
});

test('a player who is offline when the game starts can still get in', (t) => {
  const { game, players: [a] } = setup(t, ['A', 'B']);
  drop(game, a);
  assert.equal(game.start().ok, true);
  const res = rejoin(game, a);
  assert.equal(res.playerId, a.id);
  assert.equal(res.state.screen.event, 'game:intro');
});

test('the game cannot start with nobody present', (t) => {
  const { game, players: [a] } = setup(t, ['A']);
  drop(game, a);
  assert.equal(game.start().ok, false);
  rejoin(game, a);
  assert.equal(game.start().ok, true);
});

test('an absent player keeps their nickname for a moment, then it is free', (t) => {
  const { game, players: [a], tick } = setup(t, ['A']);
  drop(game, a);
  assert.equal(game.join(fakeSocket(), { name: 'a' }).ok, false);
  tick(10001);
  assert.equal(game.join(fakeSocket(), { name: 'a' }).ok, true);
  assert.equal(game.players.size, 1);
});

test('nobody can take over a nickname once the game runs', (t) => {
  const { game, players: [a], tick } = setup(t, ['A', 'B']);
  game.start();
  game.locked = false;
  drop(game, a);
  tick(60000);
  assert.equal(game.join(fakeSocket(), { name: 'A' }).ok, false);
});

test('result and leaderboard screens come back exactly as they were sent', (t) => {
  const { game, players: [a, b] } = setup(t, ['A', 'B']);
  game.start();
  game.next();
  game.next();
  game.answer(b.id, { choice: 0 });
  game.answer(a.id, { choice: 1 });
  assert.equal(rejoin(game, a).state.choice, 1);
  for (const event of ['game:result', 'game:standing']) {
    game.next();
    const sent = a.socket.last;
    assert.equal(sent.event, event);
    drop(game, a);
    assert.deepEqual(rejoin(game, a).state.screen, sent);
  }
});

test('every party step gets its own turn, and the leaderboard comes back', (t) => {
  const { game, players: [a] } = setup(t, ['A', 'B', 'C'], duel);
  game.start();
  const turns = new Set();
  for (let i = 0; i < 20 && game.state !== 'leaderboard'; i++) {
    assert.ok(!turns.has(game.turn));
    turns.add(game.turn);
    game.advance(game.state === 'write' ? new Map([...game.step.tasks].map(([id, list]) => [id, new Map(list.map((x) => [x.id, { text: id }]))])) : new Map());
  }
  const sent = a.socket.last;
  assert.equal(sent.event, 'game:standing');
  assert.deepEqual(rejoin(game, a).state.screen, sent);
});

test('someone who left the lobby for good is not in the game', (t) => {
  const { game, players: [a, b] } = setup(t, ['A', 'B']);
  drop(game, a);
  game.start();
  assert.deepEqual(game.ranking().map((r) => r.id), [b.id]);
  for (const step of ['dealing', 'question', 'reveal']) {
    game.next();
    assert.equal(game.state, step);
  }
  const res = rejoin(game, a); // back after all, one question late
  assert.equal(res.playerId, a.id);
  assert.equal(res.state.screen.data.playerCount, 2);
  assert.equal(res.state.score, 0);
});

test('a player removed while away stays out until they join again themselves', (t) => {
  const { game, players: [a] } = setup(t, ['A', 'B']);
  drop(game, a);
  game.kick(a.id);
  assert.equal(rejoin(game, a).ok, false);
  assert.equal(game.players.size, 1);
  assert.equal(game.join(fakeSocket(), { name: 'A' }).ok, true);
});

test('joining twice on one connection gives one seat', (t) => {
  const { game, players: [a] } = setup(t, ['A']);
  assert.equal(game.join(a.socket, { name: 'A' }).playerId, a.id);
  assert.equal(game.join(a.socket, { name: 'A2' }).playerId, a.id);
  assert.equal(game.players.size, 1);
});

test('abandoned seats make room in a full lobby', (t) => {
  const { game, players, tick } = setup(t, Array.from({ length: 300 }, (_, i) => `P${i}`));
  drop(game, players[7]);
  assert.equal(game.join(fakeSocket(), { name: 'New' }).ok, false);
  tick(10001);
  assert.equal(game.join(fakeSocket(), { name: 'P1' }).ok, false); // taken, so nobody loses a seat
  assert.ok(game.players.has(players[7].id));
  assert.equal(game.join(fakeSocket(), { name: 'New' }).ok, true);
  assert.equal(game.players.size, 300);
});
