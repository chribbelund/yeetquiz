'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const QRCode = require('qrcode');
const { Server } = require('socket.io');
const proxyaddr = require('proxy-addr');
const { readConfig } = require('./lib/config');
const { openDatabase, migrate } = require('./lib/db');
const { createAuth, ensureAdmin } = require('./lib/auth');
const { createMailer } = require('./lib/mail');
const { Library, LibraryError } = require('./lib/library');
const { createRoutes } = require('./lib/routes');
const { securityHeaders, ownOrigin, counter } = require('./lib/security');
const { QuizError } = require('./lib/quiz');
const { GameManager } = require('./lib/game');
const { Speech } = require('./lib/speech');

const config = readConfig();
const speech = new Speech(config.voice);
const PUBLIC_DIR = path.join(__dirname, 'public');

// Set in boot(), before the server starts listening.
let db;
let library;
let accounts;
let routes;

const app = express();
const server = http.createServer(app);
// A connection that dies silently (phone asleep, Wi-Fi switch) is noticed within
// pingInterval + pingTimeout, on both sides. Going lower would cut off phones
// that are busy uploading a big drawing on a slow network.
const io = new Server(server, { pingInterval: 5000, pingTimeout: 10000 });
const games = new GameManager(io, speech);

app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);
app.use(securityHeaders(PUBLIC_DIR, config.publicUrl));

// ---------- REST API ----------

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.get('/healthz', (req, res) => res.json({ ok: true, games: games.games.size }));

app.get('/api/config', (req, res) => res.json({ publicUrl: config.publicUrl, voice: speech.available }));

app.get('/api/qr.svg', wrap(async (req, res) => {
  const data = String(req.query.data || '').slice(0, 500);
  if (!data) return res.status(400).end();
  const svg = await QRCode.toString(data, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#1b1035', light: '#ffffff' } });
  res.type('image/svg+xml').set('Cache-Control', 'public, max-age=3600').send(svg);
}));

app.get('/api/games/:pin', (req, res) => {
  const g = games.get(req.params.pin);
  if (!g) return res.status(404).json({ error: 'No game with that PIN' });
  res.json({ pin: g.pin, title: g.quiz.title, state: g.state, joinable: !g.locked && g.state === 'lobby' });
});

// Accounts, quizzes, the quiz store and the admin panel: see lib/routes.js
app.use('/api', (req, res, next) => routes(req, res, next));

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// ---------- static frontend ----------

// Pages must match the server's events, so browsers revalidate (cheap 304s).
app.use(express.static(PUBLIC_DIR, { extensions: ['html'], maxAge: 0 }));
// Short join link, handy for typing: /123456
app.get('/:pin(\\d{6})', (req, res) => res.redirect(`/play?pin=${req.params.pin}`));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err instanceof LibraryError) return res.status(err.status).json({ error: err.message });
  if (err instanceof QuizError || err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: err.type === 'entity.parse.failed' ? 'Invalid JSON' : err.message });
  }
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'File too large (max 5 MB)' });
  // refusals from Better Auth, and requests that Express could not read
  const status = err.statusCode || err.status;
  if (status >= 400 && status < 500) return res.status(status).json({ error: err.body?.message || 'Invalid request' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

// ---------- realtime ----------

function ack(cb, payload) {
  if (typeof cb === 'function') cb(payload);
}

// Hosting needs no account, so keep one address from filling the memory with games.
const mayHost = counter(10, 60);

io.on('connection', (socket) => {
  const hostGame = () => {
    const pin = socket.data.hostPin;
    const g = pin && games.get(pin);
    return g && g.hostSocket && g.hostSocket.id === socket.id ? g : null;
  };

  // Anyone can send anything here, and an error thrown in a listener would take
  // the whole server (and every live game) down. So handlers always get an
  // object, and whatever they still trip over ends as an error reply.
  const on = (event, handler) => socket.on(event, async (...args) => {
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
    const data = args[0] === undefined ? {} : args[0];
    const invalid = { ok: false, error: 'Invalid message' };
    if (!data || typeof data !== 'object' || Array.isArray(data)) return ack(cb, invalid);
    try {
      await handler(data, cb);
    } catch (e) {
      console.error(`${event} failed:`, e);
      ack(cb, invalid);
    }
  });

  on('host:create', async ({ quizId, tab, voice }, cb) => {
    if (typeof quizId !== 'string') return ack(cb, { ok: false, error: 'Quiz not found' });
    try {
      if (!await mayHost(proxyaddr(socket.request, app.get('trust proxy fn')))) return ack(cb, { ok: false, error: 'Too many games started. Wait a few minutes and try again.' });
      // Browsers let any page open a WebSocket here, so only our own pages act as the signed-in user.
      const { headers } = socket.handshake;
      const quiz = library.play(quizId, ownOrigin(headers, config.publicUrl) ? await accounts.userFor(headers) : null);
      if (!quiz) return ack(cb, { ok: false, error: 'Quiz not found. If it is one of yours, sign in first.' });
      // Gone while we were reading the quiz: nobody would ever host this game.
      if (!socket.connected) return undefined;
      // One game per socket. Nobody will miss an earlier one that is still empty.
      const old = hostGame();
      old?.detachHost(socket);
      if (old?.state === 'lobby' && !old.players.size) old.end();
      const g = games.create(quiz);
      g.attachHost(socket, tab);
      g.setVoice(voice === true);
      ack(cb, { ok: true, pin: g.pin, hostToken: g.hostToken, state: g.hostState() });
    } catch (e) {
      console.error(e);
      ack(cb, { ok: false, error: 'Could not create game' });
    }
  });

  on('host:resume', ({ pin, hostToken, tab, takeOver }, cb) => {
    const g = games.get(pin);
    if (!g || g.hostToken !== hostToken) return ack(cb, { ok: false, error: 'Game not found' });
    // Another tab is hosting this game right now: let the host choose first.
    if (!takeOver && g.hostedElsewhere(tab)) return ack(cb, { ok: false, busy: true });
    const old = hostGame();
    if (old !== g) old?.detachHost(socket);
    g.attachHost(socket, tab);
    ack(cb, { ok: true, pin: g.pin, state: g.hostState() });
    g.replayForHost();
  });

  // The host muted the voice, turned it on, or came back.
  on('host:voice', ({ on: wanted, speak }, cb) => {
    const g = hostGame();
    if (!g) return ack(cb, { ok: false, error: 'Not hosting' });
    g.setVoice(wanted === true, speak === true);
    ack(cb, { ok: true });
  });

  on('host:start', (_, cb) => {
    const g = hostGame();
    if (!g) return ack(cb, { ok: false, error: 'Not hosting' });
    ack(cb, g.start());
  });

  on('host:next', ({ turn }, cb) => {
    const g = hostGame();
    if (!g) return ack(cb, { ok: false, error: 'Not hosting' });
    g.next(turn);
    ack(cb, { ok: true });
  });

  on('host:kick', ({ playerId }, cb) => {
    const g = hostGame();
    if (!g) return ack(cb, { ok: false, error: 'Not hosting' });
    g.kick(playerId);
    ack(cb, { ok: true });
  });

  on('host:lock', ({ locked }, cb) => {
    const g = hostGame();
    if (!g || g.state !== 'lobby') return ack(cb, { ok: false });
    if (typeof locked !== 'boolean') return ack(cb, { ok: false, error: 'Invalid message' });
    g.locked = locked;
    g.broadcastLobby();
    ack(cb, { ok: true });
  });

  on('host:end', (_, cb) => {
    const g = hostGame();
    if (!g) return ack(cb, { ok: false, error: 'Not hosting' });
    g.end();
    ack(cb, { ok: true });
  });

  on('player:join', ({ pin, name, playerId }, cb) => {
    const g = games.get(pin);
    if (!g) return ack(cb, { ok: false, error: 'No game with that PIN.' });
    const old = socket.data.player;
    const res = g.join(socket, { name: typeof name === 'string' ? name : '', playerId });
    // One seat per socket: joining another game gives up the first.
    if (res.ok && old && old.pin !== g.pin) games.get(old.pin)?.leave(socket, old);
    ack(cb, res);
  });

  // Lets a phone check that its connection still works.
  on('player:ping', (_, cb) => ack(cb, { ok: true }));

  on('player:answer', (data, cb) => {
    const ref = socket.data.player;
    const g = ref && games.get(ref.pin);
    if (!g) return ack(cb, { ok: false, error: 'Not in a game' });
    ack(cb, g.answer(ref.id, data));
  });

  on('player:vote', (data, cb) => {
    const ref = socket.data.player;
    const g = ref && games.get(ref.pin);
    if (!g) return ack(cb, { ok: false, error: 'Not in a game' });
    ack(cb, g.vote(ref.id, data.entry));
  });

  socket.on('disconnect', () => {
    const ref = socket.data.player;
    if (ref) {
      const g = games.get(ref.pin);
      if (g) g.leave(socket);
    }
    const hp = socket.data.hostPin;
    if (hp) {
      const g = games.get(hp);
      if (g) g.detachHost(socket);
    }
  });
});

// ---------- boot ----------

async function boot() {
  db = openDatabase(config.dataDir);
  const mailer = createMailer(config);
  accounts = await createAuth({ db, config, mailer });
  migrate(db);
  library = new Library(db);
  library.firstStart(config.dataDir, path.join(__dirname, 'examples'));
  await ensureAdmin(accounts, config);
  await speech.load();
  routes = createRoutes({ db, library, accounts, config, mailer });
  if (!config.publicUrl) console.warn('PUBLIC_URL is not set. Set it to your https address, so sign-in cookies are only ever sent over https.');
  server.listen(config.port, () => console.log(`YeetQuiz listening on :${config.port} (data in ${config.dataDir})`));
}

boot().catch((e) => {
  console.error('YeetQuiz could not start:', e);
  process.exit(1);
});

const shutdown = () => {
  io.close();
  server.close(() => { db?.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
