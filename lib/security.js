'use strict';

// Security headers, cross-site request checks and rate limits.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const helmet = require('helmet');
const { rateLimit, ipKeyGenerator, MemoryStore } = require('express-rate-limit');

const sha256 = (s) => `'sha256-${crypto.createHash('sha256').update(s).digest('base64')}'`;

// The pages have inline scripts and a few inline onerror="…" handlers. Allowing
// exactly those by hash means a script that someone sneaks into a quiz never runs.
function inlineScriptHashes(dir) {
  const scripts = new Set();
  const handlers = new Set();
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    if (!/\.(html|js)$/.test(name)) continue;
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    if (name.endsWith('.html')) for (const m of text.matchAll(/<script>([\s\S]*?)<\/script>/g)) scripts.add(sha256(m[1]));
    for (const m of text.matchAll(/\son[a-z]+="([^"]*)"/g)) handlers.add(sha256(m[1]));
  }
  return { scripts: [...scripts], handlers: [...handlers] };
}

function securityHeaders(publicDir, publicUrl) {
  const build = () => {
    const { scripts, handlers } = inlineScriptHashes(publicDir);
    return helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", ...scripts],
          scriptSrcAttr: handlers.length ? ["'unsafe-hashes'", ...handlers] : ["'none'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          // quizzes link to pictures anywhere on the web
          imgSrc: ["'self'", 'data:', 'blob:', 'https:', 'http:'],
          // some browsers don't count WebSockets as 'self'
          connectSrc: ["'self'", ...(publicUrl ? [publicUrl.replace(/^http/, 'ws')] : [])],
          objectSrc: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
      // Only this site, never its sibling subdomains. Browsers ignore it over http.
      strictTransportSecurity: { maxAge: 31536000, includeSubDomains: false },
    });
  };
  // While developing, pages change without a restart.
  if (process.env.NODE_ENV !== 'production') return (req, res, next) => build()(req, res, next);
  return build();
}

// Refuses changes that another website makes a visitor's browser send. (The
// session cookie is SameSite=Lax as well, so this is a second lock.)
function sameSiteOnly(publicUrl) {
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const site = req.headers['sec-fetch-site'];
    const ok = (!site || site === 'same-origin') && ownOrigin(req.headers, publicUrl);
    return ok ? next() : res.status(403).json({ error: 'Request from another site was refused' });
  };
}

// Whether the page that sent this is one of ours. Without an Origin header, no
// other site's page is involved.
function ownOrigin({ origin, host }, publicUrl) {
  return !origin || origin === publicUrl || originHost(origin) === host;
}

function originHost(origin) {
  try { return new URL(origin).host; } catch (_) { return null; }
}

// `limit` requests per `minutes` for each signed-in user, or address if there is none.
function limiter(minutes, limit) {
  return rateLimit({
    windowMs: minutes * 60 * 1000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => (req.user ? `user:${req.user.id}` : ipKeyGenerator(req.ip || '')),
    handler: (req, res) => res.status(429).json({ error: 'That was a lot at once. Wait a few minutes and try again.' }),
  });
}

// The same for things that don't arrive as web requests.
function counter(minutes, limit) {
  const store = new MemoryStore();
  store.init({ windowMs: minutes * 60 * 1000 });
  return async (ip) => (await store.increment(ipKeyGenerator(ip || ''))).totalHits <= limit;
}

module.exports = { securityHeaders, sameSiteOnly, ownOrigin, limiter, counter };
