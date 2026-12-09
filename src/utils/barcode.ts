import logger from '../logger';

/**
 * Renders a Code 128 (1D) barcode as a PNG. Returns null if the barcode library
 * is unavailable or the text cannot be encoded, so callers can skip the image
 * instead of failing the whole email/invoice.
 */
export const createCode128Png = async (text: string): Promise<Buffer | null> => {
  if (!text) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const bwipjs = require('bwip-js');
    const png: Buffer = await bwipjs.toBuffer({
      bcid: 'code128',
      text,
      scale: 3,
      height: 14,
      includetext: true,
      textxalign: 'center',
      paddingwidth: 6,
      paddingheight: 4,
      backgroundcolor: 'FFFFFF',
    });
    return png;
  } catch (error: any) {
    logger.warn({ error: error?.message, text }, 'Could not generate barcode image');
    return null;
  }
};
