const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const { loadTs } = require('./helpers/load-ts.cjs');

test('loading many barcodes does not use up the visitor general request limit', async () => {
  const { apiRateLimiter } = loadTs('src/middleware/rateLimiter.ts');
  const app = express();
  app.use(apiRateLimiter);
  app.use((_req, res) => res.send('ok'));
  const server = app.listen(0);
  const get = async (path) => (await fetch(`http://127.0.0.1:${server.address().port}${path}`)).status;
  try {
    for (let i = 0; i < 250; i += 1) assert.equal(await get(`/api/v1/barcodes?text=INV-${i}`), 200);
    assert.equal(await get('/api/v1/users/me'), 200);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
