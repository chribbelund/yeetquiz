'use strict';

// Accounts, sessions and roles, handled by Better Auth (https://better-auth.com).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PASSWORD_MIN = 10;
const PASSWORD_MAX = 128;
const NAME_RULE = /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N} ._-]{0,28}[\p{L}\p{M}\p{N}])$/u;
const RESERVED_NAMES = /^(admin|administrator|moderator|system|support|staff|yeetquiz)$/i;
// Filled in by our own server, so clients can't choose the address we rate limit.
const IP_HEADER = 'x-yeetquiz-ip';

// Signs session cookies. Made once and kept next to the database, unless one is configured.
function loadSecret(config) {
  if (config.secret) {
    if (config.secret.length < 32) throw new Error('AUTH_SECRET must be at least 32 characters long');
    return config.secret;
  }
  const file = path.join(config.dataDir, 'auth-secret');
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (saved) return saved;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const secret = crypto.randomBytes(48).toString('base64url');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

function cleanName(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
}

async function createAuth({ db, config, mailer, rateLimit = true }) {
  // Better Auth is an ES module
  const { betterAuth } = await import('better-auth');
  const { APIError } = await import('better-auth/api');
  const { admin } = await import('better-auth/plugins');
  const { getMigrations } = await import('better-auth/db/migration');
  const { fromNodeHeaders, toNodeHandler } = await import('better-auth/node');

  // Banned admins can't get in, so they don't count.
  const adminCount = () => db.prepare("SELECT COUNT(*) AS n FROM user WHERE role = 'admin' AND COALESCE(banned, 0) = 0").get().n;

  function checkName(user, { reserved = true } = {}) {
    const name = cleanName(user.name);
    if (!NAME_RULE.test(name)) {
      throw new APIError('BAD_REQUEST', { message: 'Names are 2 to 30 characters: letters, numbers, spaces, dots, dashes and underscores.' });
    }
    if (reserved && RESERVED_NAMES.test(name)) throw new APIError('BAD_REQUEST', { message: 'That name is reserved. Pick another one.' });
    if (db.prepare('SELECT 1 FROM user WHERE name = ? COLLATE NOCASE AND id IS NOT ?').get(name, user.id ?? null)) {
      throw new APIError('BAD_REQUEST', { message: 'That name is taken. Pick another one.' });
    }
    return name;
  }

  const options = {
    appName: 'YeetQuiz',
    secret: loadSecret(config),
    database: db,
    baseURL: config.publicUrl || { allowedHosts: ['*'], protocol: 'auto' },
    basePath: '/api/auth',
    telemetry: { enabled: false },
    logger: { level: 'warn' },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: PASSWORD_MIN,
      maxPasswordLength: PASSWORD_MAX,
      requireEmailVerification: !!mailer,
      revokeSessionsOnPasswordReset: true,
      ...(mailer && {
        sendResetPassword: ({ user, token }) => mailer.send(user.email, 'Choose a new YeetQuiz password',
          `Hi ${user.name},\n\nOpen this link within an hour to choose a new password:\n${config.publicUrl}/login?reset=${encodeURIComponent(token)}\n\nIf you did not ask for this, you can ignore this email.`),
        // Someone signs up with an address that has an account: tell its owner, not them.
        onExistingUserSignUp: ({ user }) => mailer.send(user.email, 'You already have a YeetQuiz account',
          `Hi ${user.name},\n\nSomeone tried to create a YeetQuiz account with your email address, but you already have one. Sign in here:\n${config.publicUrl}/login\n\nIf this was not you, you can ignore this email.`),
      }),
    },
    ...(mailer && {
      emailVerification: {
        sendOnSignUp: true,
        sendOnSignIn: true,
        autoSignInAfterVerification: true,
        sendVerificationEmail: ({ user, url }) => mailer.send(user.email, 'Confirm your email for YeetQuiz',
          `Hi ${user.name},\n\nOpen this link within an hour to confirm your email address:\n${url}\n\nIf you did not create an account, you can ignore this email.`),
      },
    }),
    user: {
      deleteUser: {
        enabled: true,
        async beforeDelete(user) {
          if (user.role === 'admin' && adminCount() <= 1) {
            throw new APIError('BAD_REQUEST', { message: 'You are the only admin. Make someone else an admin first.' });
          }
        },
      },
    },
    databaseHooks: {
      user: {
        create: { before: async (user) => ({ data: { ...user, image: null, name: checkName(user, { reserved: user.role !== 'admin' }) } }) },
        update: {
          before: async (user, ctx) => {
            const data = { ...user };
            if ('image' in data) data.image = null; // we don't show profile pictures
            if ('name' in data) data.name = checkName({ name: data.name, id: ctx?.context?.session?.user?.id });
            return { data };
          },
        },
      },
    },
    rateLimit: {
      enabled: rateLimit,
      customRules: {
        '/sign-in/email': { window: 60, max: 10 },
        '/sign-up/email': { window: 600, max: 10 },
        '/change-password': { window: 60, max: 5 },
        '/delete-user': { window: 60, max: 5 },
        '/reset-password': { window: 60, max: 5 },
      },
    },
    advanced: {
      cookiePrefix: 'yeetquiz',
      useSecureCookies: config.publicUrl.startsWith('https:'),
      ipAddress: { ipAddressHeaders: [IP_HEADER] },
      // Don't wait for mail to be sent: the wait would tell that an address has an
      // account. Better Auth logs what goes wrong before it hands the task over.
      backgroundTasks: { handler: () => {} },
    },
    plugins: [admin()],
  };

  await (await getMigrations(options)).runMigrations();
  const auth = betterAuth(options);

  // The signed-in user, or null. Always asks the database, so a ban, a new role
  // or a signed-out session counts right away.
  async function userFor(headers) {
    if (!headers.cookie) return null;
    const session = await auth.api.getSession({ headers: fromNodeHeaders(headers), query: { disableRefresh: true } });
    return session && !session.user.banned ? session.user : null;
  }

  // Makes this account an admin with this password, creating it if needed.
  async function setAdmin(email, password) {
    if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
      throw new Error(`The admin password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters long`);
    }
    const { internalAdapter, password: hasher } = await auth.$context;
    const hash = await hasher.hash(password);
    const existing = await internalAdapter.findUserByEmail(email, { includeAccounts: true });
    if (existing) {
      const { user } = existing;
      if (existing.accounts.some((a) => a.providerId === 'credential')) await internalAdapter.updatePassword(user.id, hash);
      else await internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', accountId: user.id, password: hash });
      await internalAdapter.updateUser(user.id, { role: 'admin', emailVerified: true, banned: false, banReason: null, banExpires: null });
      db.prepare('DELETE FROM session WHERE userId = ?').run(user.id);
      return 'updated';
    }
    const taken = db.prepare("SELECT 1 FROM user WHERE name = 'Admin' COLLATE NOCASE").get();
    const user = await internalAdapter.createUser({
      email, name: taken ? `Admin ${crypto.randomBytes(3).toString('hex')}` : 'Admin', role: 'admin', emailVerified: true,
    });
    await internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', accountId: user.id, password: hash });
    return 'created';
  }

  return { auth, handler: toNodeHandler(auth), userFor, setAdmin, adminCount, checkName, fromNodeHeaders };
}

// The configured admin account is only used while the site has no admin at all,
// so changing the password later in the browser is never undone by a restart.
async function ensureAdmin(accounts, config) {
  if (accounts.adminCount()) return;
  if (!config.adminEmail || !config.adminPassword) {
    console.warn('There is no admin yet. Set ADMIN_EMAIL and ADMIN_PASSWORD and restart to create one.');
    return;
  }
  try {
    const how = await accounts.setAdmin(config.adminEmail, config.adminPassword);
    console.log(`Admin account ${how} from ADMIN_EMAIL. Change its password after signing in.`);
  } catch (e) {
    // the games should stay up even if this setting is wrong
    console.error(`Could not create the admin account: ${e.message}`);
  }
}

module.exports = { createAuth, ensureAdmin, IP_HEADER, PASSWORD_MIN, PASSWORD_MAX };
