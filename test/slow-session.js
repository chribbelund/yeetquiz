'use strict';

// Loaded into the server by one-seat.test.js: looking up who a connection
// belongs to takes 300 ms when it has an x-test-slow header.

const auth = require('../lib/auth');

const { createAuth } = auth;
auth.createAuth = async (options) => {
  const accounts = await createAuth(options);
  const { userFor } = accounts;
  accounts.userFor = async (headers) => {
    if (headers['x-test-slow']) await new Promise((resolve) => { setTimeout(resolve, 300); });
    return userFor(headers);
  };
  return accounts;
};
