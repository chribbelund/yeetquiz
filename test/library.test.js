'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { io } = require('socket.io-client');
const { startServer, quiz } = require('./helpers');

let s;
let admin;
before(async () => { s = await startServer(); admin = await s.admin(); });
after(() => s.stop());

// Starts a game like the host page does, optionally with a browser's cookies.
function host(server, quizId, browser, headers = {}) {
  const socket = io(server.url, {
    transports: ['websocket'],
    extraHeaders: { ...headers, ...(browser && { cookie: [...browser.jar].map(([k, v]) => `${k}=${v}`).join('; ') }) },
  });
  return new Promise((resolve) => { socket.emit('host:create', { quizId }, (res) => { socket.close(); resolve(res); }); });
}

const create = async (b, ...args) => (await b.post('/api/quizzes', quiz(...args))).data;

test('playing needs no account, making quizzes does', async () => {
  const guest = s.browser();
  const { data } = await guest.get('/api/quizzes');
  assert.ok(data.length >= 7);
  assert.equal((await host(s, data[0].id)).ok, true);
  for (const [method, p] of [['POST', '/api/quizzes'], ['PUT', `/api/quizzes/${data[0].id}`], ['DELETE', `/api/quizzes/${data[0].id}`],
    ['GET', '/api/my/quizzes'], ['POST', `/api/quizzes/${data[0].id}/copy`], ['PUT', `/api/quizzes/${data[0].id}/vote`]]) {
    assert.equal((await guest.call(method, p, method === 'GET' ? undefined : quiz())).status, 401, `${method} ${p}`);
  }
});

test('a new quiz is private to its owner, also from admins', async () => {
  const owner = await s.user('Owner');
  const other = await s.user('Other');
  const q = await create(owner, 'Secret quiz');
  assert.deepEqual((await owner.get('/api/my/quizzes')).data.map((x) => x.id), [q.id]);
  assert.equal((await host(s, q.id, owner)).ok, true);
  assert.equal((await host(s, q.id, owner, { origin: s.url })).ok, true);
  assert.equal((await host(s, q.id, owner, { origin: 'https://sibling.example.com' })).ok, false);
  for (const b of [other, s.browser(), admin]) {
    assert.equal((await b.get(`/api/quizzes/${q.id}`)).status, 404);
    assert.equal((await host(s, q.id, b)).ok, false);
  }
  for (const b of [other, admin]) {
    assert.equal((await b.put(`/api/quizzes/${q.id}`, quiz('Mine now'))).status, 404);
    assert.equal((await b.del(`/api/quizzes/${q.id}`)).status, 404);
    assert.equal((await b.post(`/api/quizzes/${q.id}/copy`)).status, 404);
    assert.equal((await b.put(`/api/quizzes/${q.id}/publish`)).status, 404);
  }
  assert.equal((await owner.put(`/api/quizzes/${q.id}`, quiz('Renamed'))).data.title, 'Renamed');
  assert.equal((await owner.del(`/api/quizzes/${q.id}`)).status, 204);
});

test('published quizzes can be played, upvoted once and copied', async () => {
  const author = await s.user('Author');
  const fan = await s.user('Fan');
  const q = await create(author, 'Star quiz');
  assert.equal((await fan.put(`/api/quizzes/${q.id}/vote`)).status, 404);
  await author.put(`/api/quizzes/${q.id}/publish`);

  assert.equal((await host(s, q.id)).ok, true);
  assert.equal((await author.put(`/api/quizzes/${q.id}/vote`)).status, 400);
  await fan.put(`/api/quizzes/${q.id}/vote`);
  const voted = (await fan.put(`/api/quizzes/${q.id}/vote`)).data;
  assert.deepEqual([voted.votes, voted.voted], [1, true]);
  assert.equal((await fan.del(`/api/quizzes/${q.id}/vote`)).data.votes, 0);

  // readable by others, but not theirs to change
  assert.equal((await fan.put(`/api/quizzes/${q.id}`, quiz('Defaced'))).status, 403);
  assert.equal((await fan.del(`/api/quizzes/${q.id}`)).status, 403);
  assert.equal((await fan.del(`/api/quizzes/${q.id}/publish`)).status, 403);

  const copy = (await fan.post(`/api/quizzes/${q.id}/copy`)).data;
  assert.deepEqual([copy.mine, copy.published, copy.copiedFrom], [true, false, { title: 'Star quiz', author: 'Author' }]);
  await fan.put(`/api/quizzes/${copy.id}`, quiz('My version'));
  const original = (await s.browser().get(`/api/quizzes/${q.id}`)).data;
  assert.deepEqual([original.title, original.copies, original.plays, original.author], ['Star quiz', 1, 1, 'Author']);
  assert.equal(JSON.stringify(original).includes('@example.com'), false);

  await author.del(`/api/quizzes/${q.id}/publish`);
  assert.equal((await fan.get(`/api/quizzes/${q.id}`)).status, 404);
  assert.equal((await fan.get(`/api/quizzes/${copy.id}`)).data.copiedFrom, undefined);
});

test('the store sorts, searches and pages', async () => {
  const author = await s.user('Prolific');
  const fan = await s.user('Voter');
  const { data } = await author.post('/api/quizzes', Array.from({ length: 30 }, (_, i) => quiz(`Bulk ${i}`)));
  for (const q of data) await author.put(`/api/quizzes/${q.id}/publish`);
  await fan.put(`/api/quizzes/${data[7].id}/vote`);
  const store = async (query) => (await fan.get(`/api/store?${query}`)).data;
  const first = await store('q=bulk');
  assert.equal(first.quizzes[0].title, 'Bulk 7');
  assert.deepEqual([first.quizzes.length, first.more], [24, true]);
  const second = await store('q=bulk&page=2');
  assert.deepEqual([second.quizzes.length, second.more], [6, false]);
  assert.equal(new Set([...first.quizzes, ...second.quizzes].map((q) => q.id)).size, 30);
  assert.equal((await store('q=prolific&sort=new')).quizzes.length, 24);
  assert.equal((await store('q=100%25')).quizzes.length, 0);
  assert.equal((await store("q=bulk&mode=party'--&sort=constructor&page=-4")).quizzes.length, 24);
  assert.equal((await store('q=bulk&mode=party')).quizzes.length, 0);
  assert.equal((await fan.get('/api/store?q[]=a&q[]=b')).status, 200);
});

test('site-wide games are for admins to manage', async () => {
  const b = await s.user('Regular');
  assert.equal((await b.post('/api/quizzes?site=1', quiz())).status, 403);
  const site = (await admin.post('/api/quizzes?site=1', quiz('For everyone'))).data;
  assert.equal(site.site, true);
  assert.ok((await s.browser().get('/api/quizzes')).data.some((q) => q.id === site.id));
  assert.equal((await b.put(`/api/quizzes/${site.id}`, quiz('Defaced'))).status, 403);
  assert.equal((await b.post(`/api/quizzes/${site.id}/copy`)).data.mine, true);
  assert.equal((await admin.put(`/api/quizzes/${site.id}`, quiz('Still for everyone'))).status, 200);

  // someone else's quiz is copied, so its owner can't change the front page
  const q = await create(b, 'Good one');
  await b.put(`/api/quizzes/${q.id}/publish`);
  assert.equal((await b.put(`/api/admin/quizzes/${q.id}/site`)).status, 403);
  const promoted = (await admin.put(`/api/admin/quizzes/${q.id}/site`)).data;
  assert.notEqual(promoted.id, q.id);
  await b.put(`/api/quizzes/${q.id}`, quiz('Bait and switch'));
  assert.equal((await b.get(`/api/quizzes/${promoted.id}`)).data.title, 'Good one');

  // an admin's own moves there and back
  const own = await create(admin, 'Own');
  assert.equal((await admin.put(`/api/admin/quizzes/${own.id}/site`)).data.id, own.id);
  assert.equal((await admin.del(`/api/admin/quizzes/${own.id}/site`)).data.mine, true);
  assert.equal((await b.get(`/api/quizzes/${own.id}`)).status, 404);
});

test('reported quizzes can be taken out of the store for good', async () => {
  const author = await s.user('Troll');
  const reporter = await s.user('Reporter');
  const q = await create(author, 'Nasty');
  await author.put(`/api/quizzes/${q.id}/publish`);
  assert.equal((await reporter.post(`/api/quizzes/${q.id}/report`, { reason: ' ' })).status, 400);
  assert.equal((await reporter.post(`/api/quizzes/${q.id}/report`, { reason: 'Rude' })).status, 204);
  assert.equal((await author.post(`/api/quizzes/${q.id}/report`, { reason: 'Me' })).status, 400);
  const [top] = (await admin.get('/api/admin/store')).data;
  assert.deepEqual([top.id, top.reports.map((r) => [r.by, r.reason])], [q.id, [['Reporter', 'Rude']]]);

  assert.equal((await admin.put(`/api/admin/quizzes/${q.id}/block`)).status, 204);
  assert.equal((await reporter.get(`/api/quizzes/${q.id}`)).status, 404);
  assert.equal((await author.put(`/api/quizzes/${q.id}/publish`)).status, 403);
  assert.equal((await author.post(`/api/quizzes/${q.id}/copy`)).status, 403);
  assert.equal((await author.get(`/api/quizzes/${q.id}`)).data.blocked, true);
  await admin.del(`/api/admin/quizzes/${q.id}/block`);
  assert.equal((await author.put(`/api/quizzes/${q.id}/publish`)).status, 200);

  // banning the author empties their shelf
  const { data } = await admin.get('/api/admin/users?q=troll');
  await admin.put(`/api/admin/users/${data.users[0].id}/ban`);
  assert.equal((await reporter.get(`/api/quizzes/${q.id}`)).status, 404);
});

test('there is a limit to how much one user can save', async () => {
  const b = await s.user('Hoarder');
  assert.equal((await b.post('/api/quizzes', Array.from({ length: 200 }, () => quiz()))).status, 201);
  assert.equal((await b.post('/api/quizzes', quiz())).status, 409);
  const { data } = await b.get('/api/my/quizzes');
  assert.equal((await b.put(`/api/quizzes/${data[0].id}`, quiz('Edits still work'))).status, 200);
});

test('bad input is refused without breaking anything', async () => {
  const b = await s.user('Clumsy');
  assert.equal((await b.post('/api/quizzes', '{nope')).status, 400);
  assert.equal((await b.post('/api/quizzes', [])).status, 400);
  assert.equal((await b.post('/api/quizzes', [quiz(), { title: 'x' }])).status, 400);
  assert.equal((await b.get('/api/my/quizzes')).data.length, 0);
  assert.equal((await b.get('/api/quizzes/%E0%A4%A')).status, 400);
  assert.equal((await b.post('/api/quizzes', `"${'x'.repeat(5.1 * 1024 * 1024)}"`)).status, 413);
  assert.equal((await b.post('/api/auth/sign-in/email', { email: ['a'], password: {} })).status, 400);
  assert.equal((await b.get('/healthz')).status, 200);
});

test('quizzes saved before there were accounts become site-wide games', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yeetquiz-old-'));
  const dir = path.join(dataDir, 'quizzes');
  fs.mkdirSync(dir);
  const old = { id: 'abc123def456', ...quiz('From before'), createdAt: '2026-01-02T03:04:05.000Z', updatedAt: '2026-02-03T04:05:06.000Z' };
  fs.writeFileSync(path.join(dir, `${old.id}.json`), JSON.stringify(old));
  fs.writeFileSync(path.join(dir, 'broken00.json'), '{');
  const env = { ADMIN_EMAIL: '', ADMIN_PASSWORD: '' }; // deployed before anything was configured
  let site = await startServer({ dataDir, env });
  const list = async () => (await site.browser().get('/api/quizzes')).data;
  assert.deepEqual((await list()).map((q) => [q.id, q.title, q.site, q.updatedAt]), [[old.id, 'From before', true, old.updatedAt]]);
  assert.equal((await host(site, old.id)).ok, true);
  assert.ok(fs.existsSync(path.join(dir, `${old.id}.json`)));
  await site.stop();

  site = await startServer({ dataDir }); // now with an admin
  await (await site.admin()).del(`/api/quizzes/${old.id}`);
  await site.stop();
  site = await startServer({ dataDir });
  assert.deepEqual(await list(), []); // deleted stays deleted
  await site.stop();
});
