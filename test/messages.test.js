'use strict';

// Sends malformed realtime messages to a real server and checks that it stays
// up, that other games are left alone, and that normal play still works.

const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { io } = require('socket.io-client');

const HOSTILE = { toString: 1, valueOf: 1 }; // throws when turned into a string or number
const NOT_OBJECTS = [null, 'text', '', 42, true, [], [null]];
const WRONG_VALUES = [undefined, null, 'text', 42, true, [], {}, HOSTILE, [HOSTILE]];

let child;
let url;
let dataDir;
let log = '';
let quizId;
let drawId;
let partyId;
let bystander; // a game nobody attacks
let sockets = [];

const connect = () => {
  const s = io(url, { transports: ['websocket'], reconnection: false, forceNew: true });
  sockets.push(s);
  return s;
};
const ask = (s, event, ...args) => s.timeout(3000).emitWithAck(event, ...args);
const once = (s, event) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`no ${event}`)), 5000);
  s.once(event, (data) => { clearTimeout(t); resolve(data); });
});

// Quizzes that are there before the server starts become site-wide, so anyone can host them.
function addQuiz(id, quiz) {
  fs.mkdirSync(path.join(dataDir, 'quizzes'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'quizzes', `${id}.json`), JSON.stringify(quiz));
  return id;
}

async function newGame(id, names = ['Ann', 'Bo']) {
  const host = connect();
  const game = await ask(host, 'host:create', { quizId: id });
  assert.equal(game.ok, true);
  const players = [];
  for (const name of names) {
    const s = connect();
    assert.equal((await ask(s, 'player:join', { pin: game.pin, name })).ok, true);
    players.push(s);
  }
  return { host, players, pin: game.pin, hostToken: game.hostToken };
}

// Start, and skip the intro and the answer reveal, so the first question is open.
async function openQuestion(g) {
  assert.equal((await ask(g.host, 'host:start', {})).ok, true);
  const opened = once(g.players[0], 'game:question');
  await ask(g.host, 'host:next', {});
  // write/draw questions have no answers to reveal, and are open already
  await ask(g.host, 'host:next', { turn: 'dealing:0' });
  await opened;
}

async function openVote(g) {
  await openQuestion(g);
  const vote = once(g.players[0], 'game:vote');
  for (const p of g.players) assert.equal((await ask(p, 'player:answer', { drawing: [{ c: 0, w: 0, p: [1, 1, 9, 9] }] })).ok, true);
  return vote;
}

async function gameInfo(pin) {
  return (await fetch(`${url}/api/games/${pin}`)).json();
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yeetquiz-'));
  quizId = addQuiz('quizId', { title: 'Choice', questions: [{ question: 'Pick B', answers: ['A', 'B'], correct: 1, timeLimit: 60 }] });
  drawId = addQuiz('drawId', { title: 'Draw', questions: [{ type: 'drawing', question: 'Draw', timeLimit: 60 }] });
  partyId = addQuiz('partyId', { title: 'Party', mode: 'party', game: 'likely', questions: [{ question: 'Who?' }] });
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
  });
  url = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: port, DATA_DIR: dataDir } });
  child.stderr.on('data', (d) => { log += d; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
    child.once('exit', () => reject(new Error(`server did not start: ${log}`)));
  });
  log = ''; // only what the tests below cause matters
  bystander = await newGame(quizId);
  sockets = [];
});

afterEach(async () => {
  sockets.forEach((s) => s.close());
  sockets = [];
  assert.equal(child.exitCode, null, `server crashed: ${log}`);
  assert.equal((await gameInfo(bystander.pin)).state, 'lobby');
  assert.equal(bystander.host.connected && bystander.players.every((p) => p.connected), true);
});

after(() => {
  if (bystander) [bystander.host, ...bystander.players].forEach((s) => s.close());
  if (child) child.kill('SIGKILL');
  fs.rmSync(dataDir, { recursive: true, force: true });
  assert.equal(log, ''); // bad input is turned away quietly, not logged as an error
});

const EVENTS = ['host:create', 'host:resume', 'host:start', 'host:next', 'host:kick', 'host:lock', 'host:end', 'player:join', 'player:answer', 'player:vote'];

for (const event of EVENTS) {
  test(`${event} rejects payloads that are not objects`, async () => {
    const g = await newGame(quizId);
    const s = event.startsWith('host') ? g.host : g.players[0];
    for (const bad of NOT_OBJECTS) {
      assert.deepEqual(await ask(s, event, bad), { ok: false, error: 'Invalid message' }, JSON.stringify(bad));
      s.emit(event, bad); // and without asking for a reply
    }
    const info = await gameInfo(g.pin);
    assert.equal(info.state, 'lobby');
    assert.equal(info.joinable, true);
  });

  test(`${event} survives a missing payload`, async () => {
    const g = await newGame(quizId);
    const s = event.startsWith('host') ? g.host : g.players[0];
    s.emit(event);
    assert.equal(typeof (await ask(s, event)).ok, 'boolean');
  });
}

// Each field on its own, in a state where the handler actually reads it.
async function rejectsAll(s, event, field, rest = {}, allowed = () => false) {
  for (const value of WRONG_VALUES.filter((v) => !allowed(v))) {
    const res = await ask(s, event, { ...rest, [field]: value });
    assert.equal(res.ok, false, `${event} ${field}=${JSON.stringify(value)}`);
  }
}

test('host:create and host:resume reject wrong field types', async () => {
  const g = await newGame(quizId);
  const s = connect();
  await rejectsAll(s, 'host:create', 'quizId');
  await rejectsAll(s, 'host:resume', 'pin', { hostToken: g.hostToken });
  await rejectsAll(s, 'host:resume', 'hostToken', { pin: g.pin });
});

test('host:lock and host:kick ignore wrong field types', async () => {
  const g = await newGame(quizId);
  await rejectsAll(g.host, 'host:lock', 'locked', {}, (v) => v === true);
  for (const playerId of WRONG_VALUES) await ask(g.host, 'host:kick', { playerId });
  assert.equal((await gameInfo(g.pin)).joinable, true);
  const { state } = await ask(connect(), 'host:resume', { pin: g.pin, hostToken: g.hostToken });
  assert.equal(state.players.length, 2);
});

test('player:join rejects wrong field types', async () => {
  const g = await newGame(quizId);
  const s = connect();
  await rejectsAll(s, 'player:join', 'pin', { name: 'Cy' });
  await rejectsAll(s, 'player:join', 'name', { pin: g.pin }, (v) => v === 'text');
  await rejectsAll(s, 'player:join', 'playerId', { pin: g.pin });
});

test('player:answer rejects wrong field types', async () => {
  const g = await newGame(quizId);
  await openQuestion(g);
  await rejectsAll(g.players[0], 'player:answer', 'choice');
  const d = await newGame(drawId);
  await openQuestion(d);
  await rejectsAll(d.players[0], 'player:answer', 'drawing');
  assert.equal((await ask(d.players[0], 'player:answer', { drawing: [{ p: [HOSTILE, HOSTILE] }] })).ok, false);
  // none of that used up the player's answer
  assert.equal((await ask(g.players[0], 'player:answer', { choice: 1 })).ok, true);
});

test('player:vote rejects wrong field types', async () => {
  const g = await newGame(drawId);
  const { entries } = await openVote(g);
  await rejectsAll(g.players[0], 'player:vote', 'entry');
  assert.equal((await ask(g.players[0], 'player:vote', { entry: entries[0].id })).ok, true);
});

test('party games reject wrong field types', async () => {
  const g = await newGame(partyId, ['Ann', 'Bo', 'Cy']);
  assert.equal((await ask(g.host, 'host:start', {})).ok, true);
  await rejectsAll(g.players[0], 'player:answer', 'task');
  const vote = once(g.players[0], 'game:vote');
  await ask(g.host, 'host:next', {});
  const { entries } = await vote;
  await rejectsAll(g.players[0], 'player:vote', 'entry');
  const result = once(g.players[0], 'party:result');
  for (const p of g.players) assert.equal((await ask(p, 'player:vote', { entry: entries[0].id })).ok, true);
  await result;
});

test('a normal game plays from lobby to podium', async () => {
  const g = await newGame(quizId);
  assert.equal((await ask(g.host, 'host:lock', { locked: true })).ok, true);
  assert.equal((await gameInfo(g.pin)).joinable, false);
  assert.equal((await ask(g.host, 'host:lock', { locked: false })).ok, true);
  await openQuestion(g);
  const [right, wrong] = g.players.map((p) => once(p, 'game:result'));
  assert.equal((await ask(g.players[0], 'player:answer', { choice: 1 })).ok, true);
  assert.equal((await ask(g.players[1], 'player:answer', { choice: 0 })).ok, true);
  assert.equal((await right).correct, true);
  assert.equal((await wrong).correct, false);
  const podium = once(g.players[0], 'game:podium');
  await ask(g.host, 'host:next', {});
  await podium;
  const ended = once(g.players[0], 'game:ended');
  assert.equal((await ask(g.host, 'host:end', {})).ok, true);
  await ended;
});
