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
db.prepare('VACUUM INTO ?').run(file);
db.close();
fs.chmodSync(file, 0o600);
const old = fs.readdirSync(dir).filter((n) => /^yeetquiz-.*\.db$/.test(n)).sort().slice(0, -KEEP);
for (const name of old) fs.unlinkSync(path.join(dir, name));
console.log(`Saved ${file}`);
