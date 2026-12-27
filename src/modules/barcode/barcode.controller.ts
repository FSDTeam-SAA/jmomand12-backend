import { StatusCodes } from 'http-status-codes';
import catchAsync from '../../utils/catchAsync';
import { createCode128Png } from '../../utils/barcode';

// The inventory ID as a scannable image, for the invoice and order screens. It only
// draws the text it is given, so it needs no login and works in a plain <img> tag.
export const getBarcodeImage = catchAsync(async (req, res) => {
  const { text } = req.query;
  const png =
    typeof text === 'string' && /^[\x20-\x7E]{1,64}$/.test(text)
      ? await createCode128Png(text)
      : null;

  if (!png) {
    res.status(StatusCodes.BAD_REQUEST).json({ success: false, message: 'Invalid barcode text' });
    return;
  }

  res.set('Content-Type', 'image/png');
  // The website and admin run on other addresses than the API.
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  res.set('Cache-Control', 'public, max-age=86400');
  res.send(png);
});
