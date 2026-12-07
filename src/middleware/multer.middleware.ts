import fs from 'fs';
import { StatusCodes } from 'http-status-codes';
import multer from 'multer';
import path from 'path';
import AppError from '../errors/AppError';

const uploadDir = path.join(__dirname, '../../uploads');

// The folder is gitignored, so it does not exist after a fresh deploy.
// Multer will not create it when `destination` is a function.
try {
  fs.mkdirSync(uploadDir, { recursive: true });
} catch {
  // If this fails, multer's own error surfaces on the first upload.
}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    // Re-check on every upload in case the folder was removed while running.
    fs.mkdir(uploadDir, { recursive: true }, (err) => cb(err, uploadDir));
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
  },
});

const ALLOWED_TYPES = /jpeg|jpg|pdf|png|mp4|avi|mov|avif|zip|csv|webp/;

// iPhone/iPad cameras produce HEIC/HEIF. Some browsers report these with an
// empty or generic mimetype, so for these extensions we accept the generic ones too.
const HEIC_EXT = /^\.(heic|heif)$/;
const HEIC_MIME = /^(image\/(heic|heif|heic-sequence|heif-sequence)|application\/octet-stream|)$/;

export const upload = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();

    const mimetype = ALLOWED_TYPES.test(file.mimetype);
    const extname = ALLOWED_TYPES.test(ext);

    if (mimetype && extname) {
      return cb(null, true);
    }

    if (HEIC_EXT.test(ext) && HEIC_MIME.test(file.mimetype.toLowerCase())) {
      return cb(null, true);
    }

    cb(
      new AppError(
        'This file type is not allowed. Please upload JPG, PNG, WEBP or HEIC images.',
        StatusCodes.BAD_REQUEST,
      ),
    );
  },
});

/**
 * Deletes any temp files multer left on disk once the response is sent.
 * Successful uploads are already removed by uploadToCloudinary, so this only
 * catches files from failed/rejected requests.
 */
export const cleanupUploadedFiles = (req: any, res: any, next: any) => {
  res.on('finish', () => {
    const collected: Express.Multer.File[] = [];
    if (req.file) collected.push(req.file);
    if (Array.isArray(req.files)) {
      collected.push(...req.files);
    } else if (req.files && typeof req.files === 'object') {
      Object.values(req.files as Record<string, Express.Multer.File[]>).forEach((list) =>
        collected.push(...list),
      );
    }
    collected.forEach((file) => {
      if (file?.path) fs.unlink(file.path, () => undefined);
    });
  });
  next();
};
