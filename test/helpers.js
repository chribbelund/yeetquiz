'use strict';

// Starts the real server on a free port with an empty data folder.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ADMIN = { email: 'boss@example.com', password: 'correct horse battery' };
let nextIp = 1;

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function startServer({ env = {}, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yeetquiz-')) } = {}) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  let log = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { PATH: process.env.PATH, NODE_ENV: 'production', VOICE: 'off', PORT: String(port), DATA_DIR: dataDir, ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, ...env },
  });
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const exited = new Promise((resolve) => { child.on('exit', resolve); });
  for (let i = 0; ; i++) {
    if (child.exitCode !== null || i > 200) throw new Error(`The server did not start:\n${log}`);
    try { if ((await fetch(`${url}/healthz`)).ok) break; } catch (_) { /* not yet */ }
    await new Promise((r) => { setTimeout(r, 50); });
  }

  // A browser: keeps cookies, and has an address of its own for the rate limits.
  function browser({ ip = `10.0.0.${nextIp++}` } = {}) {
    const jar = new Map();
    const call = async (method, p, body, headers = {}) => {
      const res = await fetch(url + p, {
        method,
        redirect: 'manual',
        headers: {
          origin: url, 'x-forwarded-for': ip, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
          ...(body !== undefined && { 'content-type': 'application/json' }), ...headers,
        },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
      for (const c of res.headers.getSetCookie()) {
        const [, k, v] = /^([^=]+)=([^;]*)/.exec(c);
        if (v && !/max-age=0/i.test(c)) jar.set(k, v); else jar.delete(k);
      }
      const text = await res.text();
      let data = text;
      try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
      return { status: res.status, data, headers: res.headers };
    };
    return {
      jar,
      call,
      get: (p, headers) => call('GET', p, undefined, headers),
      post: (p, body = {}, headers) => call('POST', p, body, headers),
      put: (p, body = {}, headers) => call('PUT', p, body, headers),
      del: (p, body, headers) => call('DELETE', p, body, headers),
      signIn: (email, password) => call('POST', '/api/auth/sign-in/email', { email, password }),
    };
  }

  async function user(name) {
    const b = browser();
    const email = `${name.toLowerCase().replace(/\W/g, '')}@example.com`;
    const password = `${name} has a password`;
    const res = await b.post('/api/auth/sign-up/email', { name, email, password });
    if (res.status !== 200) throw new Error(`Sign up failed: ${JSON.stringify(res.data)}`);
    return Object.assign(b, { name, email, password });
  }

  async function admin() {
    const b = browser();
    const res = await b.signIn(ADMIN.email, ADMIN.password);
    if (res.status !== 200) throw new Error(`Admin sign in failed: ${JSON.stringify(res.data)}\n${log}`);
    return b;
  }

  const stop = async () => { child.kill(); await exited; };
  return { url, port, dataDir, browser, user, admin, stop, log: () => log };
}

const quiz = (title = 'Capitals', extra = {}) => ({
  title, questions: [{ question: 'Capital of France?', answers: ['Rome', 'Paris'], correct: 1 }], ...extra,
});

module.exports = { startServer, quiz, ADMIN };
