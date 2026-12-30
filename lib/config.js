'use strict';

// Everything that can be configured, read from environment variables.

const path = require('path');

function readConfig(env = process.env) {
  const publicUrl = parseUrl(env.PUBLIC_URL);
  return {
    port: Number(env.PORT) || 3000,
    dataDir: env.DATA_DIR || path.join(__dirname, '..', 'data'),
    // The address players and emails should use. '' = whatever the browser used.
    publicUrl,
    secret: env.AUTH_SECRET || '',
    adminEmail: (env.ADMIN_EMAIL || '').trim().toLowerCase(),
    adminPassword: env.ADMIN_PASSWORD || '',
    // How many reverse proxies sit in front of the app (Coolify: 1).
    trustProxy: /^\d+$/.test(env.TRUST_PROXY || '') ? Number(env.TRUST_PROXY) : 1,
    // Which voice reads the questions aloud, and the folder with the voice model.
    voice: {
      name: (env.VOICE || '').trim().toUpperCase(),
      modelDir: env.VOICE_MODEL_DIR || path.join(__dirname, '..', 'voice-model'),
    },
    smtp: env.SMTP_HOST ? {
      host: env.SMTP_HOST,
      port: Number(env.SMTP_PORT) || 587,
      user: env.SMTP_USER || '',
      pass: env.SMTP_PASSWORD || '',
      from: env.SMTP_FROM || env.SMTP_USER || '',
    } : null,
  };
}

function parseUrl(value) {
  const s = (value || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
  } catch (_) { /* reported below */ }
  console.warn(`PUBLIC_URL "${s}" is not a http(s) address and is ignored. Use something like https://quiz.example.com`);
  return '';
}

module.exports = { readConfig };
