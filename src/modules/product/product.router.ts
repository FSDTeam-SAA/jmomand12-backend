import { Router } from 'express';
import productController from './product.controller';
import { cleanupUploadedFiles, upload } from '../../middleware/multer.middleware';
import auth from '../../middleware/auth';
import { USER_ROLE } from '../user/user.constant';

const router = Router();

router.post(
  '/',
  auth(USER_ROLE.ADMIN),
  cleanupUploadedFiles,
  upload.fields([
    {
      name: 'images',
      maxCount: 10,
    },
    {
      name: 'categoryImage',
      maxCount: 1,
    },
  ]),
  productController.creteNewProduct,
);

router.post(
  '/bulk',
  auth(USER_ROLE.ADMIN),
  upload.single('file'),
  productController.productBulkUpload,
);

router.get('/', productController.getAllProducts);
router.get('/browse', productController.browseProducts);
router.get('/categories', productController.getAllCategory);
router.get(
  '/inventory',
  // auth(USER_ROLE.ADMIN, USER_ROLE.USER),
  productController.getInventoryProducts,
);
router.get('/auctions', auth(USER_ROLE.ADMIN), productController.getAuctionProducts);
router.get(
  '/inventory-monitoring',
  auth(USER_ROLE.ADMIN),
  productController.getInventoryMonitoring,
);
router.get('/:id', productController.getProductDetails);
router.patch(
  '/:id',
  auth(USER_ROLE.ADMIN),
  cleanupUploadedFiles,
  upload.array('images', 10),
  productController.updateProduct,
);
router.patch('/:id/mark-sold', auth(USER_ROLE.ADMIN), productController.markProductSold);
router.delete('/:id', auth(USER_ROLE.ADMIN), productController.deleteProduct);

const productRouter = router;
export default productRouter;
