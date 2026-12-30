'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { GameManager } = require('../lib/game');

const quiz = { title: 'T', questions: [{ question: 'Q', answers: ['a', 'b'], correct: [0], timeLimit: 20, points: 1 }] };

let nextSocket = 0;
function fakeSocket() {
  const sent = [];
  return { id: `s${++nextSocket}`, data: {}, sent, join() {}, leave() {}, emit: (event) => sent.push(event) };
}

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const notices = [];
  const io = { to: () => ({ emit: (event, data) => { if (event === 'host:status') notices.push(data.away); } }) };
  const game = new GameManager(io).create(quiz);
  const host = fakeSocket();
  game.attachHost(host, 'tab-1');
  return { game, host, notices, tick: (ms) => t.mock.timers.tick(ms) };
}

test('players are not bothered by a quick host reload', (t) => {
  const { game, host, notices, tick } = setup(t);
  game.detachHost(host);
  tick(1000);
  game.attachHost(fakeSocket(), 'tab-1');
  tick(10_000);
  assert.deepEqual(notices, []);
});

test('players hear when the host is away and back, also when they join meanwhile', (t) => {
  const { game, host, notices, tick } = setup(t);
  game.detachHost(host);
  tick(3000);
  assert.deepEqual(notices, [true]);
  assert.equal(game.join(fakeSocket(), { name: 'Ann' }).state.hostAway, true);
  game.attachHost(fakeSocket(), 'tab-2');
  assert.deepEqual(notices, [true, false]);
});

test('the notice is gone on the podium', (t) => {
  const { game, host, notices, tick } = setup(t);
  game.detachHost(host);
  tick(3000);
  game.podium();
  assert.deepEqual(notices, [true, false]);
  assert.equal(game.hostAway, false);
});

test('only another tab counts as hosting elsewhere, and only while it is connected', (t) => {
  const { game, host } = setup(t);
  assert.equal(game.hostedElsewhere('tab-1'), false);
  assert.equal(game.hostedElsewhere('tab-2'), true);
  game.detachHost(host);
  assert.equal(game.hostedElsewhere('tab-2'), false);
});

test('taking over tells the old tab, whose disconnect then changes nothing', (t) => {
  const { game, host, notices, tick } = setup(t);
  game.attachHost(fakeSocket(), 'tab-2');
  assert.deepEqual(host.sent, ['host:replaced']);
  game.detachHost(host);
  tick(5000);
  assert.deepEqual(notices, []);
  assert.equal(game.hostedElsewhere('tab-1'), true);
});
