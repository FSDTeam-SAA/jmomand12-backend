import { Router } from 'express';
import categoryController from './category.controller';
import { cleanupUploadedFiles, upload } from '../../middleware/multer.middleware';
import auth from '../../middleware/auth';
import { USER_ROLE } from '../user/user.constant';

const router = Router();

// Only admins may create or change categories (and upload their images).
router.post(
  '/',
  auth(USER_ROLE.ADMIN),
  cleanupUploadedFiles,
  upload.single('image'),
  categoryController.createNewCategory,
);
router.get('/all', categoryController.getAllCategories);
router.get('/:id', categoryController.getSingleCategory);
router.put(
  '/update/:id',
  auth(USER_ROLE.ADMIN),
  cleanupUploadedFiles,
  upload.single('image'),
  categoryController.updateCategory,
);
router.put('/toggle/:id', auth(USER_ROLE.ADMIN), categoryController.toggleDeletedCategory);

const categoryRouter = router;
export default categoryRouter;
