import { Router } from 'express';
import auctionProductController from './AuctionProduct.controller';
import auth from '../../middleware/auth';
import { USER_ROLE } from '../user/user.constant';

const router = Router();

router.get('/active', auctionProductController.getAllActiveAuction);
router.patch('/:id/withdraw', auth(USER_ROLE.ADMIN), auctionProductController.withdrawAuctionProduct);
router.get('/details/:auctionProductId', auctionProductController.getSingleAuctionProduct);
router.get('/:auctionId', auctionProductController.getProductsByAuctionId);

const auctionProductRouter = router;
export default auctionProductRouter;
