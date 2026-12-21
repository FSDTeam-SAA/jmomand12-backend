import logger from '../../logger';
import orderService from '../../modules/order/order.service';

// Backstop for Stripe's checkout.session.expired webhook: gives back stock held by
// Buy Now checkouts whose payment window has passed.
export const releaseExpiredReservationsJob = async () => {
  const released = await orderService.releaseExpiredReservations();

  if (released > 0) {
    logger.info({ released }, 'Released expired Buy Now reservations');
  }

  return released;
};
