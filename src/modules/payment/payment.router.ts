import { Router } from 'express';
import auth from '../../middleware/auth';
import { USER_ROLE } from '../user/user.constant';
import paymentController from './payment.controller';

const router = Router();

const webhookHealthCheck = (_req: any, res: any) => {
  res.status(200).json({
    success: true,
    message: 'Stripe webhook endpoint is active. Send HTTP POST requests with Stripe signature.',
  });
};

// Webhook endpoints - must be first and without authentication
// '/webhook' is the canonical path. '/weebhook' (typo) is kept so existing Stripe
// endpoint configuration keeps working.
router.get(['/webhook', '/weebhook'], webhookHealthCheck);

router.post(['/webhook', '/weebhook'], paymentController.handleStripeWebhook);


router.get('/', auth(USER_ROLE.ADMIN), paymentController.getAllPayments);
router.get(
  '/test-helper-status',
  auth(USER_ROLE.USER, USER_ROLE.ADMIN),
  paymentController.getTestHelperStatus,
);
router.post(
  '/setup-intents',
  auth(USER_ROLE.USER, USER_ROLE.ADMIN),
  paymentController.createSetupIntent,
);
router.get(
  '/setup-intents/:setupIntentId',
  auth(USER_ROLE.USER, USER_ROLE.ADMIN),
  paymentController.getSetupIntentStatus,
);
router.get(
  '/default-payment-method',
  auth(USER_ROLE.USER, USER_ROLE.ADMIN),
  paymentController.getDefaultPaymentMethodSummary,
);
router.post(
  '/default-payment-method',
  auth(USER_ROLE.USER, USER_ROLE.ADMIN),
  paymentController.saveDefaultPaymentMethod,
);
router.post(
  '/test-default-payment-method',
  auth(USER_ROLE.USER, USER_ROLE.ADMIN),
  paymentController.createTestDefaultPaymentMethod,
);

const paymentRouter = router;
export default paymentRouter;
