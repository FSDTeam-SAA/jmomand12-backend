import { Router } from 'express';
import auth from '../../middleware/auth';
import { USER_ROLE } from '../user/user.constant';
import auctionController from './auction.controller';

const router = Router();

router.post('/', auth(USER_ROLE.ADMIN), auctionController.createAuction);
router.get('/', auctionController.getAllAuctions);
// router.get('/all', auctionController.getAllAuctions);
router.get('/active', auctionController.getActiveAuction);
router.get('/upcoming', auctionController.getUpcomingAuctions);
router.get('/closing-soon', auctionController.getClosingSoonAuctions);
router.get('/closed', auctionController.getClosedAuctions);
router.get('/by-day', auctionController.getAuctionsByDay);
router.patch('/:id/close', auth(USER_ROLE.ADMIN), auctionController.closeAuction);
router.patch('/:id/cancel', auth(USER_ROLE.ADMIN), auctionController.cancelAuction);
router.delete('/:id', auth(USER_ROLE.ADMIN), auctionController.deleteAuction);
router.get('/:id', auctionController.getAuctionDetails);

const auctionRouter = router;
export default auctionRouter;
