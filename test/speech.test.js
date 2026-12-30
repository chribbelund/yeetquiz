'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { GameManager } = require('../lib/game');
const { Speech, quizLanguage, speakable } = require('../lib/speech');

const q = (question, extra) => ({ type: 'choice', question, answers: ['a', 'b'], correct: [0], timeLimit: 20, points: 1, ...extra });
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

function fakeSocket(id) {
  const sent = [];
  return { id, data: {}, sent, join() {}, leave() {}, emit: (event, data) => sent.push({ event, data }) };
}

function setup(t, { ms = 9000, quiz = {}, clip } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const toPlayers = [];
  const io = { to: () => ({ emit: (event) => toPlayers.push(event) }) };
  const speech = { clip: clip || (async () => ({ wav: Buffer.from('x'), ms })) };
  const game = new GameManager(io, speech).create({ title: 'T', questions: [q('One?'), q('Two?')], ...quiz });
  const host = fakeSocket('host');
  game.attachHost(host, 'tab');
  const player = fakeSocket('player');
  game.join(player, { name: 'A' });
  const spoken = () => host.sent.filter((m) => m.event === 'game:speak').length;
  return { game, host, player, toPlayers, spoken, tick: (n) => t.mock.timers.tick(n) };
}

test('the intro lasts until the question has been read, and only the host gets the audio', async (t) => {
  const { game, player, toPlayers, spoken, tick } = setup(t);
  game.setVoice(true);
  game.start();
  await flush();
  assert.equal(spoken(), 1);
  assert.ok(![...toPlayers, ...player.sent.map((m) => m.event)].includes('game:speak'));
  tick(9400);
  assert.equal(game.state, 'intro');
  tick(100);
  assert.equal(game.state, 'dealing');
});

test('a muted host gets no audio and the normal intro', async (t) => {
  const { game, spoken, tick } = setup(t);
  game.setVoice(false);
  game.start();
  await flush();
  tick(4000);
  assert.equal(game.state, 'dealing');
  assert.equal(spoken(), 0);
});

test('muting halfway stops waiting for the voice', async (t) => {
  const { game, tick } = setup(t);
  game.setVoice(true);
  game.start();
  await flush();
  tick(5000);
  game.setVoice(false);
  tick(500);
  assert.equal(game.state, 'dealing');
});

test('muting and unmuting while the audio is being made reads the question once', async (t) => {
  let done;
  const { game, spoken } = setup(t, { clip: () => new Promise((r) => { done = done || []; done.push(r); }) });
  game.setVoice(true);
  game.start();
  game.setVoice(false);
  game.setVoice(true);
  done.forEach((r) => r({ wav: Buffer.from('x'), ms: 1000 }));
  await flush();
  assert.equal(spoken(), 1);
});

test('a host who reloads and cannot play sound yet does not hold up the game', async (t) => {
  const { game, spoken, tick } = setup(t);
  game.setVoice(true);
  game.start();
  await flush();
  tick(3000);
  game.setVoice(true, false);
  await flush();
  assert.equal(spoken(), 1);
  tick(6500);
  assert.equal(game.state, 'dealing');
});

test('party games are left alone', (t) => {
  const { game, tick } = setup(t, { quiz: { mode: 'party', game: 'bluff', questions: [{ type: 'bluff', question: 'Q?', answer: 'Yes', decoys: [], timeLimit: 30, points: 1 }] } });
  game.join(fakeSocket('p2'), { name: 'B' });
  game.start();
  const { state } = game;
  game.setVoice(true);
  game.setVoice(false);
  assert.equal(game.state, state);
  tick(4500);
  assert.equal(game.state, state);
});

test('the language comes from the whole quiz, also without answers', () => {
  assert.equal(quizLanguage({ questions: [q('Vem skrev Pippi?'), { type: 'drawing', question: 'Rita en katt' }] }), 'sv');
  assert.equal(quizLanguage({ questions: [q('Norge gränsar mot Danmark', { answers: ['True', 'False'] })] }), 'sv');
  assert.equal(quizLanguage({ questions: [q('Who founded Malmö FF?')] }), 'en');
  assert.equal(speakable('The ___ is 🔥 https://a.b/c red'), 'The … is red');
  assert.equal(speakable('🔥'), '');
});

test('the queue of clips has a limit', async () => {
  const speech = new Speech({ modelDir: '/none' });
  speech.tts = {};
  let release;
  const gate = new Promise((r) => { release = r; });
  speech.synthesize = async () => { await gate; return { ms: 1 }; };
  const clips = Array.from({ length: 21 }, (_, i) => speech.clip(`Question ${i}`, 'en'));
  assert.equal(await clips[20], null);
  release();
  assert.deepEqual(await clips[19], { ms: 1 });
  assert.equal(speech.waiting, 0);
});
