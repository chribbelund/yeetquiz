'use strict';

// One connection holds at most one player seat and hosts at most one game, so
// it can't leave players or games behind that never go away.

const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { io } = require('socket.io-client');

let child;
let url;
let dataDir;
let quizId;
let sockets = [];

const connect = () => {
  const s = io(url, { transports: ['websocket'], reconnection: false, forceNew: true });
  sockets.push(s);
  return s;
};
const ask = (s, event, data) => s.timeout(3000).emitWithAck(event, data);
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const gameCount = async () => (await (await fetch(`${url}/healthz`)).json()).games;
const exists = async (pin) => (await fetch(`${url}/api/games/${pin}`)).ok;

async function create(host) {
  const game = await ask(host, 'host:create', { quizId, tab: 't' });
  assert.equal(game.ok, true);
  return game;
}

// `busy` means the server believes someone is hosting the game right now.
const isHosted = async (game) => !!(await ask(connect(), 'host:resume', { pin: game.pin, hostToken: game.hostToken, tab: 'other' })).busy;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yeetquiz-'));
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
  });
  url = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: port, DATA_DIR: dataDir } });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
    child.once('exit', () => reject(new Error('server did not start')));
  });
  quizId = (await (await fetch(`${url}/api/quizzes`)).json())[0].id;
});

afterEach(() => {
  sockets.forEach((s) => s.close());
  sockets = [];
});

after(() => {
  child.kill('SIGKILL');
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('joining many times in one game takes one seat', async () => {
  const host = connect();
  const { pin } = await create(host);
  let players;
  host.on('lobby:players', (d) => { players = d.players; });
  const s = connect();
  for (let i = 0; i < 20; i++) await ask(s, 'player:join', { pin, name: `P${i}` });
  await ask(host, 'host:lock', { locked: false });
  assert.equal(players.length, 1);
});

test('joining another game gives up the seat in the first', async () => {
  const [hostA, hostB] = [connect(), connect()];
  const a = await create(hostA);
  const b = await create(hostB);
  let players;
  hostA.on('lobby:players', (d) => { players = d.players; });
  const s = connect();
  const seat = await ask(s, 'player:join', { pin: a.pin, name: 'Ann' });
  // a join that is refused changes nothing
  assert.equal((await ask(s, 'player:join', { pin: b.pin, name: '' })).ok, false);
  await ask(hostA, 'host:lock', { locked: false });
  assert.equal(players[0].connected, true);

  assert.equal((await ask(s, 'player:join', { pin: b.pin, name: 'Ann' })).ok, true);
  await ask(hostA, 'host:lock', { locked: false });
  assert.equal(players[0].connected, false);
  // and nothing from the first game reaches them any more
  let stray = false;
  s.on('game:ended', () => { stray = true; });
  // the seat can still be taken back
  const back = connect();
  assert.equal((await ask(back, 'player:join', { pin: a.pin, playerId: seat.playerId })).name, 'Ann');
  await ask(hostA, 'host:end', {});
  await wait(100);
  assert.equal(stray, false);
});

test('creating games in a loop leaves no empty games behind', async () => {
  const start = await gameCount();
  const host = connect();
  for (let i = 0; i < 20; i++) await create(host);
  assert.equal(await gameCount(), start + 1);
});

test('creating a new game keeps an earlier one that has players', async () => {
  const host = connect();
  const a = await create(host);
  await ask(connect(), 'player:join', { pin: a.pin, name: 'Ann' });
  await create(host);
  assert.equal(await exists(a.pin), true);
  assert.equal(await isHosted(a), false);
});

test('taking over another game lets go of the first', async () => {
  const [h1, h2] = [connect(), connect()];
  const a = await create(h1);
  const b = await create(h2);
  assert.equal((await ask(h1, 'host:resume', { pin: b.pin, hostToken: b.hostToken, tab: 'x', takeOver: true })).ok, true);
  assert.equal(await isHosted(a), false);
  assert.equal(await isHosted(b), true);
});

test('a host who disconnects while the game is being created leaves none behind', async () => {
  // A named pipe keeps the server waiting for the quiz until we write it.
  const pipe = path.join(dataDir, 'quizzes', 'slowquiz.json');
  const quiz = fs.readFileSync(path.join(dataDir, 'quizzes', `${quizId}.json`));
  execFileSync('mkfifo', [pipe]);
  const start = await gameCount();
  const s = connect();
  await new Promise((resolve) => { s.on('connect', resolve); });
  s.emit('host:create', { quizId: 'slowquiz' });
  await wait(100);
  s.disconnect();
  await wait(100);
  await fs.promises.writeFile(pipe, quiz);
  await wait(200);
  assert.equal(await gameCount(), start);
});
