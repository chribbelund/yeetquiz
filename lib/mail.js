'use strict';

// Sends mail over SMTP. Without SMTP settings nothing is sent, and the features
// that need email (confirming addresses, resetting passwords) stay switched off.

const nodemailer = require('nodemailer');

function createMailer(config) {
  if (!config.smtp) return null;
  if (!config.publicUrl) {
    // Links in mails must never be built from what a request claims the host is.
    console.warn('SMTP is configured but PUBLIC_URL is not, so no email will be sent. Set PUBLIC_URL to turn email on.');
    return null;
  }
  const { host, port, user, pass, from } = config.smtp;
  const transport = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    // Never send the password or a reset link in the clear, except to a mail
    // server on the same machine or network that has no login.
    requireTLS: !!user && port !== 465,
    auth: user ? { user, pass } : undefined,
  });
  return {
    async send(to, subject, text) {
      await transport.sendMail({ from: { name: 'YeetQuiz', address: from }, to, subject, text });
    },
  };
}

module.exports = { createMailer };
