'use strict';

// Saved quizzes and who may do what with them.
//
// A quiz is one of:
//   site-wide  no owner; everyone can play it, admins manage it
//   private    only its owner sees it
//   published  has an owner and is in the quiz store, where everyone can play,
//              copy, report and (signed in) upvote it

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { transaction } = require('./db');
const { normalizeQuiz } = require('./quiz');

const MAX_QUIZZES = 200; // per user
const MAX_BYTES = 20 * 1024 * 1024; // per user, all quizzes together
const PAGE_SIZE = 24;

class LibraryError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const notFound = () => new LibraryError(404, 'Quiz not found');

const isAdmin = (user) => !!user && user.role === 'admin';
const isSite = (row) => row.owner_id === null;
const isOwner = (row, user) => !!user && row.owner_id === user.id;
const isPublished = (row) => !!row.published_at;
// Admins look after the store, so they see what is or was in it, but not private quizzes.
const isModerated = (row, user) => isAdmin(user) && !!(row.published_at || row.blocked_at);

const canRead = (row, user) => isSite(row) || isPublished(row) || isOwner(row, user) || isModerated(row, user);
const canEdit = (row, user) => isOwner(row, user) || (isSite(row) && isAdmin(user));
const canDelete = (row, user) => canEdit(row, user) || isModerated(row, user);

// Everything a list or card needs. ?1 is the id of whoever is looking.
const SELECT = `
  SELECT q.id, q.owner_id, q.title, q.description, q.cover_image, q.mode, q.game, q.question_count,
         q.created_at, q.updated_at, q.published_at, q.blocked_at, q.copies, q.plays,
         owner.name AS author,
         (SELECT COUNT(*) FROM vote WHERE vote.quiz_id = q.id) AS votes,
         EXISTS (SELECT 1 FROM vote WHERE vote.quiz_id = q.id AND vote.user_id = ?1) AS voted,
         origin.title AS origin_title, origin_owner.name AS origin_author
  FROM quiz q
  LEFT JOIN user owner ON owner.id = q.owner_id
  LEFT JOIN quiz origin ON origin.id = q.copied_from AND (origin.published_at IS NOT NULL OR origin.owner_id IS NULL)
  LEFT JOIN user origin_owner ON origin_owner.id = origin.owner_id`;

const SORTS = {
  top: 'votes DESC, q.copies DESC, q.published_at DESC, q.id',
  new: 'q.published_at DESC, q.id',
  played: 'q.plays DESC, votes DESC, q.published_at DESC, q.id',
};

function summary(row, user) {
  return {
    id: row.id,
    title: row.title,
    mode: row.mode,
    game: row.game || undefined,
    description: row.description,
    coverImage: row.cover_image,
    questionCount: row.question_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    site: isSite(row),
    published: isPublished(row),
    blocked: !!row.blocked_at,
    author: row.author || undefined,
    votes: row.votes,
    voted: !!row.voted,
    copies: row.copies,
    plays: row.plays,
    copiedFrom: row.origin_title ? { title: row.origin_title, author: row.origin_author || undefined } : undefined,
    mine: isOwner(row, user),
    canEdit: canEdit(row, user),
    canDelete: canDelete(row, user),
  };
}

class Library {
  constructor(db) {
    this.db = db;
    this.statements = new Map();
  }

  // Prepared once, then reused.
  sql(text) {
    if (!this.statements.has(text)) this.statements.set(text, this.db.prepare(text));
    return this.statements.get(text);
  }

  row(id) {
    return this.sql('SELECT id, owner_id, title, data, published_at, blocked_at FROM quiz WHERE id = ?').get(String(id));
  }

  // The row, if `user` may do this to it. Someone who can't even read the quiz
  // is told that it does not exist.
  allowed(id, user, can) {
    const row = this.row(id);
    if (!row || !canRead(row, user)) throw notFound();
    if (!can(row, user)) throw new LibraryError(403, 'You can only change your own quizzes');
    return row;
  }

  // ---------- reading ----------

  summary(id, user) {
    return summary(this.sql(`${SELECT} WHERE q.id = ?2`).get(user?.id ?? null, id), user);
  }

  // The whole quiz with its questions, or null.
  get(id, user) {
    const row = this.row(id);
    if (!row || !canRead(row, user)) return null;
    return { ...JSON.parse(row.data), ...this.summary(row.id, user) };
  }

  // The quiz to start a game with, or null.
  play(id, user) {
    const row = this.row(id);
    if (!row || !canRead(row, user)) return null;
    this.sql('UPDATE quiz SET plays = plays + 1 WHERE id = ?').run(row.id);
    return { id: row.id, ...JSON.parse(row.data) };
  }

  listSite(user) {
    return this.sql(`${SELECT} WHERE q.owner_id IS NULL ORDER BY q.updated_at DESC, q.id`)
      .all(user?.id ?? null).map((r) => summary(r, user));
  }

  listMine(user) {
    return this.sql(`${SELECT} WHERE q.owner_id = ?1 ORDER BY q.updated_at DESC, q.id`)
      .all(user.id).map((r) => summary(r, user));
  }

  listStore(user, { q = '', sort = 'top', mode = '', page = 1 } = {}) {
    const where = ['q.published_at IS NOT NULL'];
    const term = String(q).trim().slice(0, 100);
    if (term) {
      where.push("(q.title LIKE ?2 ESCAPE '\\' OR q.description LIKE ?2 ESCAPE '\\' OR owner.name LIKE ?2 ESCAPE '\\')");
    }
    if (mode === 'quiz' || mode === 'party') where.push(`q.mode = '${mode}'`);
    const order = Object.hasOwn(SORTS, sort) ? SORTS[sort] : SORTS.top;
    const offset = (Math.min(1000, Math.max(1, Math.trunc(Number(page)) || 1)) - 1) * PAGE_SIZE;
    // One extra row tells whether there is another page. The offset is a parameter
    // because sql() keeps every different text.
    const rows = this.sql(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${PAGE_SIZE + 1} OFFSET ?3`)
      .all(user?.id ?? null, `%${term.replace(/[\\%_]/g, '\\$&')}%`, offset);
    return { quizzes: rows.slice(0, PAGE_SIZE).map((r) => summary(r, user)), more: rows.length > PAGE_SIZE };
  }

  // ---------- writing (`data` always comes out of normalizeQuiz) ----------

  insert(data, ownerId, extra = {}) {
    const now = new Date().toISOString();
    const id = extra.id || crypto.randomBytes(8).toString('hex');
    this.sql(`INSERT INTO quiz (id, owner_id, title, description, cover_image, mode, game, question_count, data, created_at, updated_at, copied_from)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, ownerId, data.title, data.description, data.coverImage, data.mode, data.game ?? null, data.questions.length,
        JSON.stringify(data), extra.createdAt || now, extra.updatedAt || now, extra.copiedFrom ?? null);
    return id;
  }

  // Throws when this user has no room for these quizzes.
  checkRoom(user, texts, replacing = null) {
    const { n, bytes } = this.sql('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) AS bytes FROM quiz WHERE owner_id = ? AND id IS NOT ?').get(user.id, replacing);
    if (n + texts.length > MAX_QUIZZES) throw new LibraryError(409, `You can have at most ${MAX_QUIZZES} quizzes. Delete some first.`);
    if (texts.reduce((sum, t) => sum + Buffer.byteLength(t), bytes) > MAX_BYTES) throw new LibraryError(409, 'Your quizzes take up too much space. Delete some first.');
  }

  create(list, user, { site = false } = {}) {
    if (site && !isAdmin(user)) throw new LibraryError(403, 'Only admins can make site-wide games');
    return transaction(this.db, () => {
      if (!site) this.checkRoom(user, list.map((d) => JSON.stringify(d)));
      return list.map((d) => this.summary(this.insert(d, site ? null : user.id), user));
    });
  }

  update(id, data, user) {
    const row = this.allowed(id, user, canEdit);
    const text = JSON.stringify(data);
    if (!isSite(row)) this.checkRoom(user, [text], row.id);
    this.sql(`UPDATE quiz SET title = ?, description = ?, cover_image = ?, mode = ?, game = ?, question_count = ?, data = ?, updated_at = ? WHERE id = ?`)
      .run(data.title, data.description, data.coverImage, data.mode, data.game ?? null, data.questions.length, text, new Date().toISOString(), row.id);
    return this.summary(row.id, user);
  }

  remove(id, user) {
    const row = this.allowed(id, user, canDelete);
    this.sql('DELETE FROM quiz WHERE id = ?').run(row.id);
  }

  // ---------- quiz store ----------

  publish(id, user) {
    const row = this.allowed(id, user, isOwner);
    if (row.blocked_at) throw new LibraryError(403, 'An admin took this quiz out of the store, so it can’t be published.');
    if (!row.published_at) this.sql('UPDATE quiz SET published_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
    return this.summary(row.id, user);
  }

  unpublish(id, user) {
    const row = this.allowed(id, user, isOwner);
    this.sql('UPDATE quiz SET published_at = NULL WHERE id = ?').run(row.id);
    return this.summary(row.id, user);
  }

  vote(id, user, on) {
    const row = this.allowed(id, user, canRead);
    if (!on) {
      this.sql('DELETE FROM vote WHERE quiz_id = ? AND user_id = ?').run(row.id, user.id);
    } else {
      if (!isPublished(row)) throw new LibraryError(400, 'Only quizzes in the store can be upvoted');
      if (isOwner(row, user)) throw new LibraryError(400, 'You can’t upvote your own quiz');
      this.sql('INSERT OR IGNORE INTO vote (quiz_id, user_id) VALUES (?, ?)').run(row.id, user.id);
    }
    return this.summary(row.id, user);
  }

  // Puts an independent, private copy in this user's own quizzes.
  copy(id, user) {
    const row = this.allowed(id, user, canRead);
    if (row.blocked_at) throw new LibraryError(403, 'An admin took this quiz out of the store, so it can’t be copied.');
    return transaction(this.db, () => {
      this.checkRoom(user, [row.data]);
      const copyId = this.insert(JSON.parse(row.data), user.id, { copiedFrom: row.id });
      if (!isOwner(row, user)) this.sql('UPDATE quiz SET copies = copies + 1 WHERE id = ?').run(row.id);
      return this.summary(copyId, user);
    });
  }

  report(id, user, reason) {
    const row = this.allowed(id, user, canRead);
    if (!isPublished(row) || isOwner(row, user)) throw new LibraryError(400, 'Only other people’s quizzes in the store can be reported');
    const text = String(reason ?? '').trim().slice(0, 500);
    if (!text) throw new LibraryError(400, 'Say what is wrong with this quiz');
    this.sql('INSERT OR REPLACE INTO report (quiz_id, user_id, reason, created_at) VALUES (?, ?, ?, ?)').run(row.id, user.id, text, new Date().toISOString());
  }

  // ---------- admins only (the routes check the role) ----------

  // Quizzes that are or were in the store, reported ones first.
  listModeration(admin) {
    const reports = new Map();
    for (const r of this.sql('SELECT r.quiz_id, r.reason, r.created_at, u.name FROM report r JOIN user u ON u.id = r.user_id ORDER BY r.created_at DESC').all()) {
      if (!reports.has(r.quiz_id)) reports.set(r.quiz_id, []);
      reports.get(r.quiz_id).push({ by: r.name, reason: r.reason, at: r.created_at });
    }
    return this.sql(`${SELECT} WHERE q.published_at IS NOT NULL OR q.blocked_at IS NOT NULL
      ORDER BY (SELECT COUNT(*) FROM report WHERE report.quiz_id = q.id) DESC, COALESCE(q.published_at, q.blocked_at) DESC LIMIT 500`)
      .all(admin.id).map((r) => ({ ...summary(r, admin), reports: reports.get(r.id) || [] }));
  }

  dismissReports(id, admin) {
    const row = this.allowed(id, admin, canRead);
    this.sql('DELETE FROM report WHERE quiz_id = ?').run(row.id);
    return this.summary(row.id, admin);
  }

  setBlocked(id, admin, on) {
    const row = this.allowed(id, admin, isModerated);
    transaction(this.db, () => {
      if (on) {
        this.sql('UPDATE quiz SET published_at = NULL, blocked_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
        this.sql('DELETE FROM report WHERE quiz_id = ?').run(row.id);
      } else {
        // back to private: the owner decides whether to publish it again
        this.sql('UPDATE quiz SET blocked_at = NULL WHERE id = ?').run(row.id);
      }
    });
  }

  // An admin's own quiz moves to the site. Someone else's is copied, so later
  // edits by its owner never change what everyone sees on the front page.
  makeSite(id, admin) {
    const row = this.allowed(id, admin, canRead);
    if (isSite(row)) return this.summary(row.id, admin);
    return transaction(this.db, () => {
      if (!isOwner(row, admin)) return this.summary(this.insert(JSON.parse(row.data), null, { copiedFrom: row.id }), admin);
      this.sql('UPDATE quiz SET owner_id = NULL, published_at = NULL, blocked_at = NULL WHERE id = ?').run(row.id);
      this.sql('DELETE FROM vote WHERE quiz_id = ?').run(row.id);
      this.sql('DELETE FROM report WHERE quiz_id = ?').run(row.id);
      return this.summary(row.id, admin);
    });
  }

  // Takes a site-wide game off the front page and into the admin's own quizzes.
  takeSite(id, admin) {
    const row = this.allowed(id, admin, (r) => isSite(r));
    this.sql('UPDATE quiz SET owner_id = ? WHERE id = ?').run(admin.id, row.id);
    return this.summary(row.id, admin);
  }

  // ---------- settings ----------

  setting(key) {
    return this.sql('SELECT value FROM setting WHERE key = ?').get(key)?.value;
  }

  setSetting(key, value) {
    this.sql('INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, String(value));
  }

  get registrationOpen() { return this.setting('registration') !== 'closed'; }

  // ---------- first start ----------

  // Before there were accounts, quizzes were JSON files that everyone could use.
  // They become site-wide games with the same ids. The files are left in place.
  // A site with no quizzes gets the examples instead.
  firstStart(dataDir, examplesDir) {
    if (this.setting('quizzes-imported')) return;
    const dir = path.join(dataDir, 'quizzes');
    const old = jsonFiles(dir);
    const from = old.length ? dir : examplesDir;
    transaction(this.db, () => {
      let n = 0;
      for (const name of old.length ? old : jsonFiles(examplesDir)) {
        try {
          const raw = JSON.parse(fs.readFileSync(path.join(from, name), 'utf8'));
          this.insert(normalizeQuiz(raw), null, old.length ? { id: path.basename(name, '.json'), createdAt: raw.createdAt, updatedAt: raw.updatedAt } : {});
          n += 1;
        } catch (e) {
          console.warn(`Could not load quiz file ${name}: ${e.message}`);
        }
      }
      this.setSetting('quizzes-imported', new Date().toISOString());
      console.log(old.length ? `Moved ${n} of ${old.length} saved quizzes into the database as site-wide games` : `Added ${n} example quizzes`);
    });
  }
}

function jsonFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

module.exports = { Library, LibraryError, isAdmin };
