'use strict';

// The REST API for accounts, quizzes, the quiz store and the admin panel.

const crypto = require('crypto');
const express = require('express');
const { normalizeQuiz, QuizError } = require('./quiz');
const { isAdmin } = require('./library');
const { sameSiteOnly, limiter } = require('./security');
const { IP_HEADER, PASSWORD_MIN } = require('./auth');

// The only Better Auth endpoints browsers may use. The admin ones are left out
// on purpose: the routes below wrap them with checks of their own.
const AUTH_ENDPOINTS = new Set([
  'POST /sign-up/email', 'POST /sign-in/email', 'POST /sign-out',
  'POST /change-password', 'POST /update-user', 'POST /delete-user', 'POST /revoke-other-sessions',
  'POST /request-password-reset', 'POST /reset-password',
  'POST /send-verification-email', 'GET /verify-email',
]);

const USERS_PER_PAGE = 50;

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function createRoutes({ db, library, accounts, config, mailer }) {
  const router = express.Router();
  const { auth, userFor, fromNodeHeaders } = accounts;
  const small = express.json({ limit: '16kb' });
  const large = express.json({ limit: '5mb' });
  const saveLimit = limiter(10, 120);
  const storeLimit = limiter(10, 200);
  const reportLimit = limiter(60, 20);

  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.use(sameSiteOnly(config.publicUrl));

  // ---------- accounts ----------

  router.use('/auth', small, (req, res, next) => {
    if (!AUTH_ENDPOINTS.has(`${req.method} ${req.path}`)) return res.status(404).json({ error: 'Not found' });
    if (req.path === '/sign-up/email' && !library.registrationOpen) {
      return res.status(403).json({ message: 'New accounts are closed on this site right now.' });
    }
    // Better Auth looks at the email address first. Checking the name before that
    // keeps a refused name from telling whether the address has an account.
    if (req.path === '/sign-up/email') accounts.checkName({ name: req.body?.name });
    if (req.path === '/delete-user' && typeof req.body?.password !== 'string') {
      return res.status(400).json({ message: 'Enter your password to delete your account.' });
    }
    req.headers[IP_HEADER] = req.ip || '';
    return next();
  }, (req, res, next) => accounts.handler(req, res).catch(next));

  router.use(wrap(async (req, res, next) => {
    req.user = await userFor(req.headers);
    next();
  }));
  const signedIn = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Sign in first' }));
  const adminOnly = (req, res, next) => (isAdmin(req.user) ? next() : res.status(req.user ? 403 : 401).json({ error: 'Admins only' }));

  router.get('/me', wrap(async (req, res) => {
    if (req.user) {
      // keeps people who come back signed in, by renewing their cookie
      const { headers } = await auth.api.getSession({ headers: fromNodeHeaders(req.headers), returnHeaders: true });
      const cookies = headers.getSetCookie();
      if (cookies.length) res.set('Set-Cookie', cookies);
    }
    res.json({
      user: req.user && { name: req.user.name, email: req.user.email, admin: isAdmin(req.user) },
      registration: library.registrationOpen,
      email: !!mailer,
      passwordMin: PASSWORD_MIN,
    });
  }));

  // ---------- quizzes ----------

  router.get('/quizzes', (req, res) => res.json(library.listSite(req.user)));
  router.get('/my/quizzes', signedIn, (req, res) => res.json(library.listMine(req.user)));
  router.get('/store', (req, res) => res.json(library.listStore(req.user, req.query)));

  router.get('/quizzes/:id', (req, res) => {
    const quiz = library.get(req.params.id, req.user);
    if (!quiz) return res.status(404).json({ error: 'Quiz not found' });
    return res.json(quiz);
  });

  // Create one quiz, or import several at once by posting an array
  // (or { "quizzes": [...] }). Admins can add ?site=1 to make site-wide games.
  router.post('/quizzes', signedIn, saveLimit, large, (req, res) => {
    const { body } = req;
    const site = req.query.site === '1';
    const list = Array.isArray(body) ? body : Array.isArray(body?.quizzes) ? body.quizzes : null;
    if (!list) return res.status(201).json(library.create([normalizeQuiz(body)], req.user, { site })[0]);
    if (!list.length) throw new QuizError('No quizzes in the array');
    if (list.length > 200) throw new QuizError('Import at most 200 quizzes at a time');
    const normalized = list.map((q, i) => {
      try { return normalizeQuiz(q); } catch (e) { e.message = `Quiz ${i + 1}: ${e.message}`; throw e; }
    });
    return res.status(201).json(library.create(normalized, req.user, { site }));
  });

  router.put('/quizzes/:id', signedIn, saveLimit, large, (req, res) => {
    res.json(library.update(req.params.id, normalizeQuiz(req.body), req.user));
  });

  router.delete('/quizzes/:id', signedIn, (req, res) => {
    library.remove(req.params.id, req.user);
    res.status(204).end();
  });

  // ---------- quiz store ----------

  router.put('/quizzes/:id/publish', signedIn, storeLimit, (req, res) => res.json(library.publish(req.params.id, req.user)));
  router.delete('/quizzes/:id/publish', signedIn, storeLimit, (req, res) => res.json(library.unpublish(req.params.id, req.user)));
  router.put('/quizzes/:id/vote', signedIn, storeLimit, (req, res) => res.json(library.vote(req.params.id, req.user, true)));
  router.delete('/quizzes/:id/vote', signedIn, storeLimit, (req, res) => res.json(library.vote(req.params.id, req.user, false)));
  router.post('/quizzes/:id/copy', signedIn, saveLimit, (req, res) => res.status(201).json(library.copy(req.params.id, req.user)));
  router.post('/quizzes/:id/report', signedIn, reportLimit, small, (req, res) => {
    library.report(req.params.id, req.user, req.body?.reason);
    res.status(204).end();
  });

  // ---------- admin panel ----------

  const admin = express.Router();
  router.use('/admin', adminOnly, small, admin);

  admin.get('/overview', (req, res) => {
    const count = (sql) => db.prepare(sql).get().n;
    res.json({
      registration: library.registrationOpen,
      email: !!mailer,
      publicUrl: config.publicUrl,
      users: count('SELECT COUNT(*) AS n FROM user'),
      quizzes: count('SELECT COUNT(*) AS n FROM quiz'),
      published: count('SELECT COUNT(*) AS n FROM quiz WHERE published_at IS NOT NULL'),
      reports: count('SELECT COUNT(*) AS n FROM report'),
    });
  });

  admin.put('/registration', (req, res) => {
    if (typeof req.body?.open !== 'boolean') return res.status(400).json({ error: '"open" must be true or false' });
    library.setSetting('registration', req.body.open ? 'open' : 'closed');
    return res.json({ registration: library.registrationOpen });
  });

  admin.get('/store', (req, res) => res.json(library.listModeration(req.user)));
  admin.put('/quizzes/:id/block', (req, res) => { library.setBlocked(req.params.id, req.user, true); res.status(204).end(); });
  admin.delete('/quizzes/:id/block', (req, res) => { library.setBlocked(req.params.id, req.user, false); res.status(204).end(); });
  admin.delete('/quizzes/:id/reports', (req, res) => { library.dismissReports(req.params.id, req.user); res.status(204).end(); });
  admin.put('/quizzes/:id/site', (req, res) => res.json(library.makeSite(req.params.id, req.user)));
  admin.delete('/quizzes/:id/site', (req, res) => res.json(library.takeSite(req.params.id, req.user)));

  admin.get('/users', (req, res) => {
    const term = `%${String(req.query.q || '').trim().slice(0, 100).replace(/[\\%_]/g, '\\$&')}%`;
    const page = Math.min(10000, Math.max(1, Math.trunc(Number(req.query.page)) || 1));
    const rows = db.prepare(`
      SELECT id, name, email, emailVerified, role, banned, createdAt,
             (SELECT COUNT(*) FROM quiz WHERE owner_id = user.id) AS quizzes,
             (SELECT COUNT(*) FROM quiz WHERE owner_id = user.id AND published_at IS NOT NULL) AS published
      FROM user WHERE name LIKE ?1 ESCAPE '\\' OR email LIKE ?1 ESCAPE '\\'
      ORDER BY createdAt DESC, id LIMIT ${USERS_PER_PAGE + 1} OFFSET ${(page - 1) * USERS_PER_PAGE}`).all(term);
    res.json({
      users: rows.slice(0, USERS_PER_PAGE).map((u) => ({
        id: u.id, name: u.name, email: u.email, verified: !!u.emailVerified, admin: u.role === 'admin', banned: !!u.banned,
        createdAt: new Date(u.createdAt).toISOString(), quizzes: u.quizzes, published: u.published, you: u.id === req.user.id,
      })),
      more: rows.length > USERS_PER_PAGE,
    });
  });

  // Admins can't do these things to themselves, so there is always one left.
  admin.use('/users/:id', (req, res, next) => {
    if (req.params.id === req.user.id) return res.status(400).json({ error: 'You can’t do this to your own account' });
    if (!db.prepare('SELECT 1 FROM user WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'User not found' });
    return next();
  });
  const act = (fn) => wrap(async (req, res) => {
    const result = await fn(req.params.id, fromNodeHeaders(req.headers), req);
    console.log(`Admin ${req.user.id}: ${req.method} ${req.originalUrl}`);
    if (result) res.json(result); else res.status(204).end();
  });

  admin.put('/users/:id/admin', act(async (userId, headers) => { await auth.api.setRole({ headers, body: { userId, role: 'admin' } }); }));
  admin.delete('/users/:id/admin', act(async (userId, headers) => { await auth.api.setRole({ headers, body: { userId, role: 'user' } }); }));
  // Banning signs the user out and takes their quizzes out of the store.
  admin.put('/users/:id/ban', act(async (userId, headers) => {
    await auth.api.banUser({ headers, body: { userId } });
    db.prepare('UPDATE quiz SET published_at = NULL WHERE owner_id = ?').run(userId);
  }));
  admin.delete('/users/:id/ban', act(async (userId, headers) => { await auth.api.unbanUser({ headers, body: { userId } }); }));
  // A new password that the admin passes on, for sites without email.
  admin.post('/users/:id/password', act(async (userId, headers) => {
    const password = crypto.randomBytes(12).toString('base64url');
    await auth.api.setUserPassword({ headers, body: { userId, newPassword: password } });
    await auth.api.revokeUserSessions({ headers, body: { userId } });
    return { password };
  }));
  admin.delete('/users/:id', act(async (userId, headers) => { await auth.api.removeUser({ headers, body: { userId } }); }));

  return router;
}

module.exports = { createRoutes };
