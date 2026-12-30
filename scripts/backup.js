'use strict';

// Writes a consistent copy of the database to DATA_DIR/backups while the site
// keeps running, and keeps the newest 14:
//   node scripts/backup.js

const fs = require('fs');
const path = require('path');
const { readConfig } = require('../lib/config');
const { openDatabase } = require('../lib/db');

const KEEP = 14;

const dir = path.join(readConfig().dataDir, 'backups');
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = path.join(dir, `yeetquiz-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
const db = openDatabase(readConfig().dataDir);
// Under another name until it is complete, so that a copy that stopped half way
// (a full disk, say) never counts as a backup.
const part = `${file}.part`;
try {
  db.prepare('VACUUM INTO ?').run(part);
  fs.chmodSync(part, 0o600);
  fs.renameSync(part, file);
} catch (e) {
  for (const name of [part, `${part}-journal`]) fs.rmSync(name, { force: true });
  throw e;
} finally {
  db.close();
}
const old = fs.readdirSync(dir).filter((n) => /^yeetquiz-.*\.db$/.test(n)).sort().slice(0, -KEEP);
for (const name of old) fs.unlinkSync(path.join(dir, name));
console.log(`Saved ${file}`);
