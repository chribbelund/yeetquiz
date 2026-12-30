'use strict';

// One SQLite file holds everything that is saved: accounts and sessions (their
// tables belong to Better Auth, see auth.js) and quizzes, votes and reports.

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

// Each entry runs once, in order. Never edit one that has shipped: add another.
const MIGRATIONS = [
  `
  CREATE UNIQUE INDEX user_name_unique ON user (name COLLATE NOCASE);

  CREATE TABLE quiz (
    id TEXT PRIMARY KEY,
    -- NULL means a site-wide game, which every admin manages
    owner_id TEXT REFERENCES user (id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    cover_image TEXT NOT NULL,
    mode TEXT NOT NULL,
    game TEXT,
    question_count INTEGER NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    published_at TEXT, -- in the quiz store since
    blocked_at TEXT,   -- taken out of the store by an admin
    copied_from TEXT REFERENCES quiz (id) ON DELETE SET NULL,
    copies INTEGER NOT NULL DEFAULT 0,
    plays INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX quiz_owner ON quiz (owner_id, updated_at);
  CREATE INDEX quiz_published ON quiz (published_at) WHERE published_at IS NOT NULL;
  CREATE INDEX quiz_copied_from ON quiz (copied_from);

  CREATE TABLE vote (
    quiz_id TEXT NOT NULL REFERENCES quiz (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES user (id) ON DELETE CASCADE,
    PRIMARY KEY (quiz_id, user_id)
  ) WITHOUT ROWID;
  CREATE INDEX vote_user ON vote (user_id);

  CREATE TABLE report (
    quiz_id TEXT NOT NULL REFERENCES quiz (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES user (id) ON DELETE CASCADE,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (quiz_id, user_id)
  ) WITHOUT ROWID;
  CREATE INDEX report_user ON report (user_id);

  CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  `,
];

function openDatabase(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'yeetquiz.db');
  const db = new DatabaseSync(file, { timeout: 5000 });
  fs.chmodSync(file, 0o600); // password hashes live here
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  return db;
}

// Runs after Better Auth has made its own tables, since ours point at them.
function migrate(db) {
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  if (version > MIGRATIONS.length) throw new Error('The database was made by a newer version of YeetQuiz');
  for (let v = version; v < MIGRATIONS.length; v++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

module.exports = { openDatabase, migrate, transaction };
