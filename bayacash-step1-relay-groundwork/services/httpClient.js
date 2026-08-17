// services/httpClient.js
//
// Shared axios instance used by all payment providers.
// Sets a global 15-second timeout so a hanging provider can never
// indefinitely block a /process-tip request and exhaust the connection pool.

const axios = require('axios');

const httpClient = axios.create({
  timeout: 15_000, // 15 seconds — enough for any real provider response
});

module.exports = httpClient;
