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

const party = (game, questions, extra) => ({ mode: 'party', game, questions: questions.map((question) => ({ type: 'freetext', question, answer: 'Yes', decoys: ['No', 'Maybe'], timeLimit: 30, points: 1 })), ...extra });

// Plays a party game with the host pressing next, and returns what was read on each step.
async function playParty(t, quiz) {
  const read = [];
  const s = setup(t, { quiz, clip: async (text) => ({ wav: text, ms: 9000 }) });
  const { game, host, tick } = s;
  ['B', 'C'].forEach((name) => game.join(fakeSocket(name), { name }));
  game.setVoice(true);
  game.start();
  for (let i = 0; i < 40 && game.state !== 'podium'; i++) {
    host.sent.length = 0;
    await flush();
    const said = host.sent.filter((m) => m.event === 'game:speak').map((m) => m.data.wav);
    read.push([game.state, ...said]);
    if (game.state === 'write') {
      for (const id of game.players.keys()) for (const task of game.openTasks(id)) game.answer(id, { task: task.id, text: `Lie ${id}`, drawing: [{ c: 0, w: 0, p: [1, 1, 2, 2] }] });
      tick(500);
    } else game.next();
  }
  return read;
}

test('bluff reads the rules, then each question once', async (t) => {
  const read = await playParty(t, party('bluff', ['Vad är detta?', 'Vad är det där?']));
  assert.match(read[0][1], /^Bluff\. Write a lie/);
  assert.deepEqual(read.slice(1), [
    ['write', 'Vad är detta?'], ['vote'], ['result'],
    ['write', 'Vad är det där?'], ['vote'], ['result'],
  ]);
});

test('duels keep prompts secret until the vote', async (t) => {
  const read = await playParty(t, party('duel', ['Same prompt'], { rounds: 1 }));
  assert.equal(read[0][0], 'intro');
  assert.deepEqual(read[1], ['write']);
  assert.deepEqual(read.slice(2), Array(3).fill([['vote', 'Same prompt'], ['result']]).flat());
});

test('sketch never reads the secret titles, and likely reads every question', async (t) => {
  const sketch = await playParty(t, party('sketch', ['Secret one', 'Secret two', 'Secret three'], { rounds: 1 }));
  assert.ok(!sketch.flat().some((line) => /Secret/.test(line)));
  assert.equal(sketch.flat().filter((line) => /^Drawing \d of 3/.test(line)).length, 3);
  t.mock.timers.reset();
  const likely = await playParty(t, party('likely', ['Who one?', 'Who two?']));
  assert.deepEqual(likely.slice(1), [['vote', 'Who one?'], ['result'], ['vote', 'Who two?'], ['result']]);
});

test('party rules stay up until they have been read, unless muted', async (t) => {
  const { game, tick, spoken } = setup(t, { quiz: party('bluff', ['Q?']) });
  game.join(fakeSocket('B'), { name: 'B' });
  game.setVoice(true);
  assert.equal(game.qIndex, -1); // preparing the rules does not start the game
  game.start();
  await flush();
  assert.equal(spoken(), 1);
  tick(9400);
  assert.equal(game.state, 'intro');
  tick(100);
  assert.equal(game.state, 'write');
  t.mock.timers.reset();
  const muted = setup(t, { quiz: party('bluff', ['Q?']) });
  muted.game.join(fakeSocket('B'), { name: 'B' });
  muted.game.start();
  muted.game.setVoice(true);
  await flush();
  muted.tick(1000);
  muted.game.setVoice(false);
  muted.tick(5999);
  assert.equal(muted.game.state, 'intro');
  muted.tick(1);
  assert.equal(muted.game.state, 'write');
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
