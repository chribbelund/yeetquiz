'use strict';

// Gives an account admin rights and a new password, creating it if needed.
// For when nobody can get into the admin panel any more:
//   node scripts/make-admin.js you@example.com

const crypto = require('crypto');
const { readConfig } = require('../lib/config');
const { openDatabase } = require('../lib/db');
const { createAuth } = require('../lib/auth');

async function main() {
  const email = (process.argv[2] || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error('Usage: node scripts/make-admin.js you@example.com');
  const config = readConfig();
  const db = openDatabase(config.dataDir);
  const { setAdmin } = await createAuth({ db, config, mailer: null });
  const password = crypto.randomBytes(15).toString('base64url');
  const how = await setAdmin(email, password);
  db.close();
  console.log(`Account ${how}. Sign in as ${email} with this password, then change it on your account page:\n${password}`);
}

main().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
