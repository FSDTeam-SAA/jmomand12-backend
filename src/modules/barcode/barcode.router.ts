import { Router } from 'express';
import { barcodeRateLimiter } from '../../middleware/rateLimiter';
import { getBarcodeImage } from './barcode.controller';

const barcodeRouter = Router();

barcodeRouter.get('/', barcodeRateLimiter, getBarcodeImage);

export default barcodeRouter;
