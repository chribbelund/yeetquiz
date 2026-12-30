'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { GameManager } = require('../lib/game');

const choice = (n) => ({ question: 'Q', answers: ['a', 'b', 'c', 'd', 'e', 'f'].slice(0, n), correct: [0], timeLimit: 20, points: 1 });

let nextSocket = 0;
function fakeSocket() {
  const sent = [];
  return { id: `s${++nextSocket}`, data: {}, sent, join() {}, leave() {}, emit: (event, data) => sent.push({ event, data }) };
}

function setup(t, question) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const toPlayers = [];
  const io = { to: () => ({ emit: (event, data) => toPlayers.push({ event, data }) }) };
  const game = new GameManager(io).create({ title: 'T', questions: [question] });
  const host = fakeSocket();
  game.attachHost(host, 'tab-1');
  const { playerId } = game.join(fakeSocket(), { name: 'A' });
  game.start();
  return { game, host, playerId, toPlayers, tick: (ms) => t.mock.timers.tick(ms) };
}

test('answers are revealed on the host screen before the clock starts', (t) => {
  const { game, host, playerId, toPlayers, tick } = setup(t, choice(4));
  tick(4000);
  assert.equal(game.state, 'dealing');
  assert.deepEqual(host.sent.at(-1).data.answers, ['a', 'b', 'c', 'd']);
  assert.equal(toPlayers.at(-1).event, 'game:dealing');
  assert.equal(toPlayers.at(-1).data.answers, undefined); // no head start for anyone
  assert.equal(game.answer(playerId, { choice: 0 }).ok, false);
  const { leadMs, stepMs } = host.sent.at(-1).data;
  tick(leadMs + 4 * stepMs);
  assert.equal(game.state, 'dealing'); // the last answer has just landed
  tick(400);
  assert.equal(game.state, 'question');
  assert.equal(game.answer(playerId, { choice: 0 }).ok, true);
  tick(400);
  assert.equal(game.players.get(playerId).score, 1000); // the reveal costs no points
});

test('write and draw questions have nothing to reveal and open right away', (t) => {
  for (const type of ['freetext', 'drawing']) {
    t.mock.timers.reset();
    const { game, tick } = setup(t, { type, question: 'Q', timeLimit: 20, points: 1 });
    tick(4000);
    assert.equal(game.state, 'question');
  }
});

test('host and players who reload during the reveal get it back', (t) => {
  const { game, playerId, tick } = setup(t, choice(2));
  tick(4000);
  tick(1500);
  const again = fakeSocket();
  game.attachHost(again, 'tab-1');
  game.replayForHost();
  assert.equal(again.sent.at(-1).event, 'game:dealing');
  assert.equal(again.sent.at(-1).data.elapsedMs, 1500);
  const { state } = game.join(fakeSocket(), { playerId });
  assert.equal(state.screen.event, 'game:dealing');
  assert.equal(state.screen.data.answers, undefined);
});

test('a skip pressed on the reveal does not end the question that just opened', (t) => {
  const { game } = setup(t, choice(2));
  game.next(game.turn);
  const { turn } = game;
  game.next(turn);
  assert.equal(game.state, 'question');
  game.next(turn); // arrives late
  assert.equal(game.state, 'question');
  game.next(game.turn);
  assert.equal(game.state, 'reveal');
});
