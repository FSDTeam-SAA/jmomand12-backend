const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');
const { loadTs } = require('./helpers/load-ts.cjs');

const MB = 1024 * 1024;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fit-image-'));
const { fitImageForUpload } = loadTs('src/utils/fitImage.ts');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

// Random pixels barely compress, which gives a large file like a detailed camera photo.
const noise = async (name, width, height, options = {}) => {
  const file = path.join(dir, name);
  const image = sharp(crypto.randomBytes(width * height * 3), { raw: { width, height, channels: 3 } });
  await (name.endsWith('.png') ? image.png() : image.jpeg({ quality: 95 }))
    .withMetadata(options)
    .toFile(file);
  return file;
};

const check = async (result) => {
  const { width, height } = await sharp(result).metadata();
  assert.ok(fs.statSync(result).size <= 10 * MB, 'over the 10MB image host limit');
  assert.ok(width * height <= 25_000_000, 'over the 25 megapixel limit');
  return { width, height };
};

test('a photo over 10MB is made small enough and the original is removed', async () => {
  const file = await noise('big.jpg', 3600, 3600);
  assert.ok(fs.statSync(file).size > 10 * MB);
  const result = await fitImageForUpload(file);
  await check(result);
  assert.notStrictEqual(result, file);
  assert.strictEqual(fs.existsSync(file), false);
});

test('a photo over 25 megapixels is scaled down and keeps its orientation', async () => {
  const file = path.join(dir, 'wide.jpg');
  await sharp({ create: { width: 8064, height: 6048, channels: 3, background: '#888' } })
    .jpeg()
    .withMetadata({ orientation: 6 }) // camera held upright
    .toFile(file);
  const { width, height } = await check(await fitImageForUpload(file));
  assert.ok(height > width, 'the upright photo was turned on its side');
});

test('a large PNG is made small enough', async () => {
  await check(await fitImageForUpload(await noise('big.png', 2400, 2400)));
});

test('a small photo is uploaded untouched', async () => {
  const file = await noise('small.jpg', 200, 200);
  assert.strictEqual(await fitImageForUpload(file), file);
});

test('files that are not resizable photos are left alone', async () => {
  for (const name of ['photo.heic', 'items.zip', 'broken.jpg']) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, Buffer.alloc(11 * MB));
    assert.strictEqual(await fitImageForUpload(file), file);
  }
});
