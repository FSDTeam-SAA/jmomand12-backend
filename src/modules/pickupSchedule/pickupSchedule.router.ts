import { Router } from 'express';
import pickupScheduleController from './pickupSchedule.controller';
import auth from '../../middleware/auth';
import { USER_ROLE } from '../user/user.constant';

const router = Router();

router.post(
  '/',
  auth(USER_ROLE.USER, USER_ROLE.ADMIN),
  pickupScheduleController.requestForPickupSchedule,
);
router.get('/all', auth(USER_ROLE.ADMIN), pickupScheduleController.getAllPickupSchedules);
router.get(
  '/my-requests',
  auth(USER_ROLE.USER),
  pickupScheduleController.getMyRequestForPickupProduct,
);

router.get('/fee-preview', auth(USER_ROLE.USER), pickupScheduleController.getPickupFeePreview);

router.get('/:auctionId', pickupScheduleController.getAuctionPickupSchedule);
router.patch(
  '/:id/status',
  auth(USER_ROLE.ADMIN),
  pickupScheduleController.updatePickupScheduleStatus,
);

router.patch('/:id/fee', auth(USER_ROLE.ADMIN), pickupScheduleController.updatePickupFeeStatus);

const pickupScheduleRouter = router;
export default pickupScheduleRouter;
