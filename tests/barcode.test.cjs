const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadTs } = require('./helpers/load-ts.cjs');

const barcode = loadTs('src/utils/barcode.ts');

async function call(text) {
  const { getBarcodeImage } = loadTs('src/modules/barcode/barcode.controller.ts', {
    '../../utils/barcode': barcode,
    '../../utils/catchAsync': loadTs('src/utils/catchAsync.ts'),
  });
  const res = {
    statusCode: 200, headers: {}, body: null,
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
  };
  // catchAsync does not return the handler's promise, so wait for the response
  await new Promise((resolve, reject) => {
    const done = res.send;
    res.send = res.json = function (body) { done.call(this, body); resolve(); return this; };
    getBarcodeImage({ query: { text } }, res, reject);
  });
  return res;
}

test('an inventory ID is returned as a PNG barcode that other sites may display', async () => {
  const res = await call('INV-2026-0042');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'image/png');
  assert.equal(res.headers['Cross-Origin-Resource-Policy'], 'cross-origin');
  assert.equal(res.body.subarray(1, 4).toString(), 'PNG');
});

test('empty, oversized or unprintable text is refused', async () => {
  for (const text of [undefined, '', 'x'.repeat(65), 'bad\u0000value', ['a', 'b']]) {
    assert.equal((await call(text)).statusCode, 400);
  }
});
