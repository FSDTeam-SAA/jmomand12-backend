import { Types } from 'mongoose';
import { StatusCodes } from 'http-status-codes';
import AppError from '../../errors/AppError';
import Product from '../product/product.model';
import Order from './order.model';
import { OrderStatus } from './order.interface';

// Last-unit protection for Buy Now checkouts.
//
// A product's sellable stock is `quantity - reservedQuantity`. Checkout atomically
// "reserves" units with one conditional update per product, so when two customers
// race for the last unit exactly one wins and the other is told the item is
// unavailable before any Stripe session (and therefore any charge) exists.
// The hold ends when the order is paid (units are deducted for good), or is
// released because payment was cancelled / the checkout session expired.

// Stripe requires Checkout Sessions to live at least 30 minutes; the reservation
// uses the same window plus a small buffer so the two never disagree.
export const RESERVATION_MINUTES = 31;

export interface ReservationItem {
  product: Types.ObjectId | string;
  quantity: number;
  title?: string;
}

const clampedSubtract = (field: string, qty: number) => ({
  $max: [0, { $subtract: [{ $ifNull: [field, 0] }, qty] }],
});

export const releaseItems = async (items: ReservationItem[]) => {
  for (const item of items) {
    await Product.updateOne({ _id: item.product }, [
      { $set: { reservedQuantity: clampedSubtract('$reservedQuantity', item.quantity) } },
    ]);
  }
};

// Reserves every item or none. Throws a 400 naming the unavailable product.
export const reserveItems = async (items: ReservationItem[]) => {
  const reserved: ReservationItem[] = [];

  for (const item of items) {
    const claimed = await Product.findOneAndUpdate(
      {
        _id: item.product,
        type: 'for_sale',
        inventoryStatus: 'available',
        $expr: {
          $gte: [
            { $subtract: ['$quantity', { $ifNull: ['$reservedQuantity', 0] }] },
            item.quantity,
          ],
        },
      },
      { $inc: { reservedQuantity: item.quantity } },
      { new: true },
    );

    if (!claimed) {
      await releaseItems(reserved);
      const name = item.title ? `"${item.title}"` : 'An item in your cart';
      throw new AppError(
        `${name} is no longer available. Another customer is checking out with it right now.`,
        StatusCodes.CONFLICT,
      );
    }

    reserved.push(item);
  }
};

// Turns reserved units into a completed sale: deducts stock and drops the hold.
export const commitReservedItems = async (items: ReservationItem[]) => {
  for (const item of items) {
    await Product.updateOne({ _id: item.product }, [
      {
        $set: {
          quantity: clampedSubtract('$quantity', item.quantity),
          reservedQuantity: clampedSubtract('$reservedQuantity', item.quantity),
        },
      },
      {
        $set: {
          inventoryStatus: {
            $cond: [{ $lte: ['$quantity', 0] }, 'unavailable', '$inventoryStatus'],
          },
        },
      },
    ]);
  }
};

// Idempotently ends the hold on a still-pending order. Only the caller that flips
// `reservationActive` from true to false gives the units back, so the webhook,
// the cancel endpoint and the sweeper can all call this safely.
export const releaseReservation = async (
  orderId: Types.ObjectId | string,
  newStatus: Extract<OrderStatus, 'cancelled' | 'failed'> = 'cancelled',
): Promise<boolean> => {
  const order = await Order.findOneAndUpdate(
    { _id: orderId, status: 'pending', reservationActive: true },
    { $set: { status: newStatus, reservationActive: false } },
    { new: true },
  );

  if (!order) return false;

  await releaseItems(order.items);
  return true;
};
