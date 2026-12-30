'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { startServer, quiz, ADMIN } = require('./helpers');

let s;
before(async () => { s = await startServer(); });
after(() => s.stop());

test('people can sign up, sign out and sign in', async () => {
  const ann = await s.user('Ann');
  assert.deepEqual((await ann.get('/api/me')).data.user, { name: 'Ann', email: 'ann@example.com', admin: false });
  assert.equal((await ann.post('/api/auth/sign-out')).status, 200);
  assert.equal((await ann.get('/api/me')).data.user, null);
  assert.equal((await ann.signIn(ann.email, 'the wrong password')).status, 401);
  assert.equal((await ann.signIn(ann.email, ann.password)).status, 200);
  assert.equal((await ann.get('/api/me')).data.user.name, 'Ann');
});

test('nobody can give themselves a role', async () => {
  const b = s.browser();
  await b.post('/api/auth/sign-up/email', { name: 'Sneaky', email: 'sneaky@example.com', password: 'long enough password', role: 'admin' });
  assert.notEqual((await b.get('/api/me')).data.user?.admin, true);
  const c = await s.user('Sneakier');
  await c.post('/api/auth/update-user', { role: 'admin' });
  assert.equal((await c.get('/api/me')).data.user.admin, false);
});

test('names are unique, tidy and not reserved, and passwords are long enough', async () => {
  await s.user('Taken');
  const signUp = (name, password = 'long enough password') => s.browser().post('/api/auth/sign-up/email', { name, email: `x${Math.random()}@example.com`, password });
  for (const name of ['taken', ' TAKEN ', 'admin', 'x', '<b>hi</b>', 'a'.repeat(31), 'new\u202Eline']) {
    assert.equal((await signUp(name)).status, 400, name);
  }
  assert.equal((await signUp('Short', 'tooshort')).status, 400);
  assert.equal((await signUp('Åsa Öberg')).status, 200);
});

test('a name can be changed, but not to one in use', async () => {
  const b = await s.user('Before');
  await s.user('Occupied');
  assert.equal((await b.post('/api/auth/update-user', { name: 'occupied' })).status, 400);
  assert.equal((await b.post('/api/auth/update-user', { name: 'After' })).status, 200);
  assert.equal((await b.post('/api/auth/update-user', { name: 'after' })).status, 200);
  assert.equal((await b.get('/api/me')).data.user.name, 'after');
});

test('session cookies are out of reach for scripts and other sites', async () => {
  const res = await s.browser().signIn(ADMIN.email, ADMIN.password);
  const cookie = res.headers.getSetCookie().find((c) => c.includes('session_token'));
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
});

test('requests from other sites are refused', async () => {
  const b = await s.user('Victim');
  assert.equal((await b.post('/api/quizzes', quiz(), { origin: 'https://evil.example' })).status, 403);
  assert.equal((await b.post('/api/quizzes', quiz(), { origin: 'null' })).status, 403);
  assert.equal((await b.post('/api/quizzes', quiz(), { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await b.post('/api/auth/sign-out', {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await b.get('/api/me')).data.user.name, 'Victim');
});

test('guessing passwords is slowed down, whatever address the client claims', async () => {
  const b = s.browser({ ip: '10.9.9.9' });
  const statuses = [];
  for (let i = 0; i < 12; i++) {
    statuses.push((await b.post('/api/auth/sign-in/email', { email: ADMIN.email, password: `guess number ${i}` },
      { 'x-forwarded-for': `1.2.3.${i}, 10.9.9.9`, 'x-yeetquiz-ip': `1.2.3.${i}` })).status);
  }
  assert.equal(statuses[0], 401);
  assert.equal(statuses.at(-1), 429);
});

test('a new password signs out other devices', async () => {
  const phone = await s.user('Twodevices');
  const laptop = s.browser();
  await laptop.signIn(phone.email, phone.password);
  const res = await laptop.post('/api/auth/change-password', { currentPassword: phone.password, newPassword: 'another long password', revokeOtherSessions: true });
  assert.equal(res.status, 200);
  assert.equal((await phone.get('/api/me')).data.user, null);
  assert.equal((await laptop.get('/api/me')).data.user.name, 'Twodevices');
});

test('deleting an account needs its password and takes its quizzes along', async () => {
  const b = await s.user('Leaver');
  const { data } = await b.post('/api/quizzes', quiz('Gone soon'));
  await b.put(`/api/quizzes/${data.id}/publish`);
  assert.equal((await b.post('/api/auth/delete-user', {})).status, 400);
  assert.equal((await b.post('/api/auth/delete-user', { password: 'not the password' })).status, 400);
  assert.equal((await b.post('/api/auth/delete-user', { password: b.password })).status, 200);
  assert.equal((await b.get('/api/me')).data.user, null);
  assert.equal((await s.browser().get(`/api/quizzes/${data.id}`)).status, 404);
});

test('admin endpoints are closed to everyone else', async () => {
  const b = await s.user('Curious');
  for (const [method, p] of [['GET', '/api/admin/users'], ['GET', '/api/admin/overview'], ['GET', '/api/admin/store'], ['PUT', '/api/admin/registration'], ['PUT', '/api/admin/users/x/admin']]) {
    assert.equal((await b.call(method, p)).status, 403, p);
    assert.equal((await s.browser().call(method, p)).status, 401, p);
  }
  // Better Auth's own admin and session endpoints are not reachable at all, not even for admins
  const admin = await s.admin();
  for (const p of ['admin/list-users', 'admin/impersonate-user', '/admin/set-role', '%61dmin/list-users', 'x/../admin/list-users', 'get-session', 'list-sessions']) {
    assert.equal((await admin.get(`/api/auth/${p}`)).status, 404, p);
  }
});

test('admins manage users, but not themselves', async () => {
  const admin = await s.admin();
  const b = await s.user('Managed');
  const find = async (q) => (await admin.get(`/api/admin/users?q=${q}`)).data.users[0];
  const { id } = await find('managed@');
  const self = await find('boss@');
  assert.equal(self.you, true);
  for (const [method, p] of [['DELETE', ''], ['DELETE', '/admin'], ['PUT', '/ban'], ['POST', '/password']]) {
    assert.equal((await admin.call(method, `/api/admin/users/${self.id}${p}`)).status, 400, p);
  }
  assert.equal((await admin.post('/api/auth/delete-user', { password: ADMIN.password })).status, 400);

  await admin.put(`/api/admin/users/${id}/admin`);
  assert.equal((await b.get('/api/me')).data.user.admin, true);
  assert.equal((await admin.del(`/api/admin/users/${id}/admin`)).status, 204);
  assert.equal((await b.get('/api/admin/users')).status, 403);

  const { data } = await admin.post(`/api/admin/users/${id}/password`);
  assert.equal((await b.get('/api/me')).data.user, null);
  assert.equal((await b.signIn(b.email, b.password)).status, 401);
  assert.equal((await b.signIn(b.email, data.password)).status, 200);

  assert.equal((await admin.put(`/api/admin/users/${id}/ban`)).status, 204);
  assert.equal((await b.get('/api/me')).data.user, null);
  assert.equal((await b.signIn(b.email, data.password)).status, 403);
  await admin.del(`/api/admin/users/${id}/ban`);
  assert.equal((await b.signIn(b.email, data.password)).status, 200);

  assert.equal((await admin.del(`/api/admin/users/${id}`)).status, 204);
  assert.equal((await b.get('/api/me')).data.user, null);
});

test('admins can close registration', async () => {
  const admin = await s.admin();
  await admin.put('/api/admin/registration', { open: false });
  assert.equal((await s.browser().get('/api/me')).data.registration, false);
  const res = await s.browser().post('/api/auth/sign-up/email', { name: 'Late', email: 'late@example.com', password: 'long enough password' });
  assert.equal(res.status, 403);
  await admin.put('/api/admin/registration', { open: true });
  await s.user('Late');
});

test('pages only run their own scripts', async () => {
  for (const p of ['/', '/play', '/host', '/edit', '/store', '/login', '/account', '/admin']) {
    const { status, headers } = await s.browser().get(p);
    assert.equal(status, 200, p);
    const csp = headers.get('content-security-policy');
    assert.doesNotMatch(csp.split(';').find((d) => d.startsWith('script-src ')), /unsafe-inline/);
    assert.match(csp, /frame-ancestors 'none'/);
  }
});

test('the first admin is only made once, and make-admin.js gets you back in', async () => {
  const first = await startServer();
  const admin = await first.admin();
  await admin.post('/api/auth/change-password', { currentPassword: ADMIN.password, newPassword: 'my own new password' });
  await first.stop();
  const second = await startServer({ dataDir: first.dataDir });
  try {
    assert.equal((await second.browser().signIn(ADMIN.email, ADMIN.password)).status, 401);
    assert.equal((await second.browser().signIn(ADMIN.email, 'my own new password')).status, 200);
    const run = (file, ...args) => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', file), ...args],
      { env: { ...process.env, DATA_DIR: first.dataDir }, encoding: 'utf8', stdio: 'pipe' });
    const password = run('make-admin.js', ADMIN.email).trim().split('\n').at(-1);
    assert.equal((await second.browser().signIn(ADMIN.email, password)).status, 200);
    assert.match(run('backup.js'), /Saved .*yeetquiz-.*\.db/);
  } finally { await second.stop(); }
});

test('a banned admin does not count as the last one', async () => {
  const site = await startServer();
  try {
    const admin = await site.admin();
    await site.user('Second');
    const { id } = (await admin.get('/api/admin/users?q=second')).data.users[0];
    await admin.put(`/api/admin/users/${id}/admin`);
    await admin.put(`/api/admin/users/${id}/ban`);
    assert.equal((await admin.post('/api/auth/delete-user', { password: ADMIN.password })).status, 400);
    await admin.del(`/api/admin/users/${id}/ban`);
    assert.equal((await admin.post('/api/auth/delete-user', { password: ADMIN.password })).status, 200);
  } finally { await site.stop(); }
});

test('it runs without any configuration', async () => {
  const bare = await startServer({ env: { ADMIN_EMAIL: '', ADMIN_PASSWORD: '' } });
  try {
    assert.match(bare.log(), /There is no admin yet/);
    assert.equal((await (await bare.user('Solo')).get('/api/me')).data.user.name, 'Solo');
  } finally { await bare.stop(); }
});

test('with email on, addresses are confirmed and passwords can be reset', async () => {
  const mail = await mailServer();
  const site = await startServer({ env: { PUBLIC_URL: 'https://quiz.example.com', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port), SMTP_FROM: 'quiz@example.com' } });
  try {
    const b = site.browser();
    const call = (p, body) => b.post(`/api/auth/${p}`, body, { origin: 'https://quiz.example.com' });
    const account = { name: 'Mia', email: 'mia@example.com', password: 'long enough password' };
    assert.equal((await call('sign-up/email', { ...account, callbackURL: '/login?verified=1' })).status, 200);
    assert.equal((await b.get('/api/me')).data.user, null);
    assert.equal((await call('sign-in/email', account)).data.code, 'EMAIL_NOT_VERIFIED');

    const link = new URL((await mail.next(/Confirm/)).match(/https:\/\/\S+/)[0]);
    assert.equal(link.origin, 'https://quiz.example.com');
    const confirmed = await b.get(link.pathname + link.search);
    assert.equal(confirmed.status, 302);
    assert.match(confirmed.headers.getSetCookie().join(), /__Secure-.*Secure/);
    assert.equal((await b.get('/api/me')).data.user.name, 'Mia');

    // signing up again looks the same to a stranger, but the owner hears about it
    const again = await site.browser().post('/api/auth/sign-up/email', { ...account, name: 'Mallory' }, { origin: 'https://quiz.example.com' });
    assert.equal(again.status, 200);
    await mail.next(/already have/);

    // a name that is refused is refused for every address
    for (const email of [account.email, 'nobody@example.com']) {
      const res = await site.browser().post('/api/auth/sign-up/email', { ...account, email, name: 'admin' }, { origin: 'https://quiz.example.com' });
      assert.equal(res.status, 400, email);
    }

    // the link in the mail never follows a forged Host header
    await b.post('/api/auth/request-password-reset', { email: account.email }, { origin: 'https://quiz.example.com', 'x-forwarded-host': 'evil.example' });
    const reset = new URL((await mail.next(/Choose a new/)).match(/https:\/\/\S+/)[0]);
    assert.equal(reset.origin, 'https://quiz.example.com');
    const token = reset.searchParams.get('reset');
    assert.equal((await call('reset-password', { token, newPassword: 'brand new password' })).status, 200);
    assert.equal((await b.get('/api/me')).data.user, null);
    assert.equal((await call('reset-password', { token, newPassword: 'brand new password 2' })).status, 400);
    assert.equal((await call('sign-in/email', { email: account.email, password: 'brand new password' })).status, 200);
  } finally { await site.stop(); mail.close(); }
});

test('answers do not wait for the mail server, which would give away who has an account', async () => {
  const sockets = [];
  const silent = net.createServer((c) => { sockets.push(c); c.on('error', () => {}); });
  await new Promise((resolve) => { silent.listen(0, '127.0.0.1', resolve); });
  const site = await startServer({ env: { PUBLIC_URL: 'https://quiz.example.com', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(silent.address().port), SMTP_FROM: 'quiz@example.com' } });
  try {
    const answer = site.browser().post('/api/auth/request-password-reset', { email: ADMIN.email }, { origin: 'https://quiz.example.com' });
    const late = new Promise((resolve) => { setTimeout(resolve, 5000, { status: 'too late' }).unref(); });
    assert.equal((await Promise.race([answer, late])).status, 200);
  } finally {
    sockets.forEach((c) => c.destroy());
    silent.close();
    await site.stop();
  }
});

// Just enough SMTP to receive mail.
function mailServer() {
  const mails = [];
  const server = net.createServer((c) => {
    let body = null;
    let rest = '';
    c.write('220 test\r\n');
    c.on('error', () => {});
    c.on('data', (d) => {
      const lines = (rest + d).split('\r\n');
      rest = lines.pop();
      for (const line of lines) {
        if (body !== null) {
          if (line === '.') { mails.push(body.replace(/=\n/g, '').replace(/=3D/g, '=')); body = null; c.write('250 ok\r\n'); } else body += `${line.replace(/^\.\./, '.')}\n`;
        } else if (line === 'DATA') { body = ''; c.write('354 go\r\n'); } else c.write(line === 'QUIT' ? '221 bye\r\n' : '250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      close: () => server.close(),
      async next(subject) {
        for (let i = 0; i < 100; i++) {
          const at = mails.findIndex((m) => subject.test(m));
          if (at >= 0) return mails.splice(at, 1)[0];
          await new Promise((r) => { setTimeout(r, 50); });
        }
        throw new Error(`No mail matching ${subject}: ${mails.join('\n---\n')}`);
      },
    }));
  });
}
