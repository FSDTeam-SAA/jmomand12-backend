import fs from 'fs';
import path from 'path';

// The image host's plan rejects anything bigger than this.
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 25_000_000;
// 16 megapixels at most, which stays inside both limits.
const MAX_SIDE = 4000;
// HEIC is not listed: the image library cannot decode it.
const RESIZABLE = /^\.(jpe?g|png|webp)$/i;

// Returns the path to upload: a smaller copy when a photo is over the image host's
// limits, otherwise the file as it is.
export const fitImageForUpload = async (filePath: string): Promise<string> => {
  if (!RESIZABLE.test(path.extname(filePath))) return filePath;

  const output = `${filePath}.fit.webp`;
  try {
    // Loaded here so a problem with the library cannot stop the API from starting.
    const sharp = require('sharp');
    const { width = 0, height = 0 } = await sharp(filePath).metadata();
    if (fs.statSync(filePath).size <= MAX_BYTES && width * height <= MAX_PIXELS) return filePath;

    await sharp(filePath)
      .rotate() // apply the camera's orientation before its tag is dropped
      .resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 85 })
      .toFile(output);
  } catch {
    // Not a readable image: let the image host give its own error.
    fs.rmSync(output, { force: true });
    return filePath;
  }
  fs.unlinkSync(filePath);
  return output;
};
