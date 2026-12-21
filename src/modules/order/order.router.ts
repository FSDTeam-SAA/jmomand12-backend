import { Router } from 'express';
import orderController from './order.controller';
import paymentController from '../payment/payment.controller';
import auth from '../../middleware/auth';
import { USER_ROLE } from '../user/user.constant';

const router = Router();

// Start a Stripe Checkout Session for items currently in the cart
router.post(
  '/checkout',
  auth(USER_ROLE.USER),
  orderController.checkout
);

// Tax + final total for the current cart, shown before the customer pays
router.get(
  '/checkout-preview',
  auth(USER_ROLE.USER),
  orderController.getCheckoutPreview
);

// Customer left Stripe Checkout without paying: release the items held for them
router.post(
  '/cancel',
  auth(USER_ROLE.USER),
  orderController.cancelCheckout
);

// Raw Stripe webhook endpoint to process session completion events.
// This route must not be protected by authentication.
router.get('/webhook', (_req, res) => {
  res.status(200).json({
    success: true,
    message: 'Order webhook endpoint is active. Send HTTP POST requests with Stripe signature.',
  });
});
// Same handler as /payment/webhook, so whichever URL is configured in Stripe behaves identically.
router.post('/webhook', paymentController.handleStripeWebhook);

// Confirms a Checkout Session directly with Stripe (used by the success page).
router.get(
  '/verify-session',
  auth(USER_ROLE.USER),
  orderController.verifySession
);

// Retrieve the logged-in customer's own order history
router.get(
  '/me',
  auth(USER_ROLE.USER),
  orderController.getMyOrders
);

// Retrieve all customer orders (Admin access only)
router.get(
  '/',
  auth(USER_ROLE.ADMIN),
  orderController.getAllOrders
);

const orderRouter = router;
export default orderRouter;
