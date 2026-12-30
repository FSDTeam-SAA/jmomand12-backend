import crypto from 'crypto';
import { Types } from 'mongoose';
import QRCode from 'qrcode';
import Stripe from 'stripe';
import { StatusCodes } from 'http-status-codes';
import config from '../../config';
import AppError from '../../errors/AppError';
import sendEmail from '../../utils/sendEmail';
import { createCode128Png } from '../../utils/barcode';
import { Cart } from '../cart/cart.model';
import Product from '../product/product.model';
import { User } from '../user/user.model';
import Order from './order.model';
import Settings from '../settings/settings.model';
import PickupSchedule from '../pickupSchedule/pickupSchedule.model';
import { buyNowDeadline, formatDay } from '../../utils/pickupDays';
import logger from '../../logger';
import { calculateBuyNowCharges } from './order.pricing';
import {
  RESERVATION_MINUTES,
  commitReservedItems,
  releaseItems,
  releaseReservation,
  reserveItems,
} from './order.reservation';

const isProbablyPlaceholderKey = (key?: string) => {
  if (!key) return true;
  return (
    key.includes('your_') ||
    key.includes('****************') ||
    key.endsWith('_key') ||
    !/^sk_(test|live)_[A-Za-z0-9]/.test(key)
  );
};

import { getStripe } from '../../utils/stripe.utils';
import { nextYearlyNumber } from '../../utils/sequence';

const requireStripe = (): Stripe => getStripe();

const generateOrderNumber = () => nextYearlyNumber('ORD', Order, 'orderNumber');

const generatePickupCode = () => crypto.randomBytes(4).toString('hex').toUpperCase();

const hashPickupToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

const createPickupQrDataUrl = async (pickupToken: string) => {
  const qrPayload = `${config.app.frontendUrl}/pickup/verify?token=${pickupToken}`;
  return QRCode.toDataURL(qrPayload, {
    margin: 1,
    width: 240,
  });
};

const sendOrderConfirmationEmail = async (params: {
  to: string;
  customerName: string;
  orderNumber: string;
  items: { title: string; inventoryId?: string; quantity: number; price: number }[];
  totalAmount: number;
  subtotal?: number;
  salesTaxAmount?: number;
  stateTaxRate?: number;
  stateTaxLabel?: string;
  pickupCode: string;
  pickupQrDataUrl?: string;
  pickupDeadline?: string;
}) => {
  const itemsList = params.items
    .map(
      (item) =>
        `<li><strong>${item.title}</strong> x ${item.quantity} - $${(
          item.price * item.quantity
        ).toFixed(2)}</li>`
    )
    .join('');

  // Images are attached inline (cid:) because most mail apps block data: URLs.
  const attachments: { filename: string; content: Buffer; contentType: string; cid: string }[] = [];
  const attach = (cid: string, content: Buffer) =>
    attachments.push({ filename: `${cid}.png`, content, contentType: 'image/png', cid });

  const qr = params.pickupQrDataUrl?.match(/^data:image\/png;base64,(.+)$/);
  if (qr) attach('pickup-qr', Buffer.from(qr[1], 'base64'));

  let barcodes = '';
  for (let index = 0; index < params.items.length; index += 1) {
    const item = params.items[index];
    const png = item.inventoryId ? await createCode128Png(item.inventoryId) : null;
    if (!png) continue;
    attach(`item-barcode-${index}`, png);
    barcodes += `<p style="margin:12px 0;">${item.title} &middot; ${item.inventoryId}<br/>
      <img alt="Barcode ${item.inventoryId}" src="cid:item-barcode-${index}" style="max-width:100%;" /></p>`;
  }

  await sendEmail({
    to: params.to,
    subject: `Order ${params.orderNumber} Confirmed - Pickup Ready`,
    html: `
      <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #111;">
        <h2>Thank you for your purchase!</h2>
        <p>Hello ${params.customerName},</p>
        <p>Your payment was successful and your order is ready for pickup scheduling.</p>
        <p><strong>Order Number:</strong> ${params.orderNumber}</p>
        <p><strong>Items:</strong></p>
        <ul>${itemsList}</ul>
        ${
          params.salesTaxAmount != null && params.subtotal != null
            ? `<p><strong>Subtotal:</strong> $${params.subtotal.toFixed(2)}<br/>
               <strong>${params.stateTaxLabel || 'Sales Tax'} (${params.stateTaxRate ?? 0}%):</strong> $${params.salesTaxAmount.toFixed(2)}</p>`
            : ''
        }
        <p><strong>Total Paid:</strong> $${params.totalAmount.toFixed(2)}</p>
        <p><strong>Pickup Code:</strong> ${params.pickupCode}</p>
        ${qr ? '<p><img alt="Pickup QR Code" src="cid:pickup-qr" width="180" height="180" /></p>' : ''}
        ${barcodes}
        <p>Please schedule your pickup from your customer dashboard before visiting the warehouse.${
          params.pickupDeadline ? ` Please collect your order by <strong>${params.pickupDeadline}</strong>.` : ''
        }</p>
      </div>
    `,
    attachments,
  });
};

const sendOrderRefundEmail = async (params: {
  to: string;
  customerName: string;
  orderNumber: string;
  items: { title: string; quantity: number }[];
  totalAmount: number;
}) => {
  const itemsList = params.items
    .map((item) => `<li><strong>${item.title}</strong> x ${item.quantity}</li>`)
    .join('');

  await sendEmail({
    to: params.to,
    subject: `Order ${params.orderNumber} Refunded - Item No Longer Available`,
    html: `
      <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #111;">
        <h2>Your payment has been refunded</h2>
        <p>Hello ${params.customerName},</p>
        <p>Another customer completed checkout for the same item just before your payment went through, so we could not fulfil your order. We are sorry for the inconvenience.</p>
        <p><strong>Order Number:</strong> ${params.orderNumber}</p>
        <ul>${itemsList}</ul>
        <p><strong>Refunded:</strong> $${params.totalAmount.toFixed(2)} (the full amount, including tax)</p>
        <p>The refund goes back to your original payment method and usually appears within 5-10 business days.</p>
      </div>
    `,
  });
};

const getPlatformSettings = () => Settings.findOne({ key: 'platform' }).lean();

// Previews exactly what checkout will charge, so the cart page can show the tax
// and final total before the customer pays.
const getCheckoutPreview = async (email: string) => {
  const user = await User.findOne({ email });
  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  const cartItems = await Cart.find({ userId: user._id, type: 'cart' }).populate('productId');
  const priced = cartItems
    .filter((item) => item.productId)
    .map((item) => ({
      price: (item.productId as any).price || 0,
      quantity: item.quantity || 1,
    }));

  return calculateBuyNowCharges(priced, await getPlatformSettings());
};

// Ends a still-pending checkout: closes the Stripe session so it can no longer be
// paid, then releases the held stock. If the customer actually finished paying,
// the order is finalized instead of cancelled.
const settlePendingOrder = async (
  orderId: string | Types.ObjectId,
  newStatus: 'cancelled' | 'failed' = 'cancelled',
) => {
  const order = await Order.findById(orderId);
  if (!order || order.status !== 'pending') {
    return { released: false };
  }

  if (order.stripeSessionId) {
    try {
      const stripeClient = requireStripe();
      const session = await stripeClient.checkout.sessions.retrieve(order.stripeSessionId);

      if (session.status === 'complete') {
        if (session.payment_status === 'paid') {
          await processCheckoutSessionCompleted(session);
        }
        return { released: false, paid: true };
      }

      if (session.status === 'open') {
        await stripeClient.checkout.sessions.expire(session.id);
      }
    } catch (error: any) {
      // Release anyway. If the customer still manages to pay, the payment is
      // refunded automatically when the unit turns out to be gone.
      logger.warn(
        { error: error?.message, orderId: String(order._id) },
        'Could not close Stripe checkout session while releasing reservation',
      );
    }
  }

  return { released: await releaseReservation(order._id, newStatus) };
};

const checkout = async (email: string) => {
  const user = await User.findOne({ email });
  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  // Free this customer's own abandoned checkouts first so they never block themselves.
  const staleOrders = await Order.find({
    customer: user._id,
    status: 'pending',
    reservationActive: true,
  }).select('_id');
  for (const stale of staleOrders) {
    await settlePendingOrder(stale._id, 'cancelled');
  }

  const cartItems = await Cart.find({ userId: user._id, type: 'cart' }).populate('productId');
  if (!cartItems.length) {
    throw new AppError('Cart is empty', StatusCodes.BAD_REQUEST);
  }

  // Validate cart items stock and type
  for (const item of cartItems) {
    const product = item.productId as any;
    if (!product) {
      throw new AppError('Product in cart not found', StatusCodes.NOT_FOUND);
    }

    if (product.type !== 'for_sale') {
      throw new AppError(
        `Product "${product.title}" is not for direct sale.`,
        StatusCodes.BAD_REQUEST
      );
    }

    if (product.inventoryStatus !== 'available') {
      throw new AppError(
        `Product "${product.title}" is no longer available for purchase.`,
        StatusCodes.BAD_REQUEST
      );
    }

    // Units held by other customers' in-progress checkouts are not sellable.
    const sellable = (product.quantity || 0) - (product.reservedQuantity || 0);
    if (sellable <= 0) {
      throw new AppError(
        `Product "${product.title}" is currently unavailable. Another customer is checking out with it.`,
        StatusCodes.CONFLICT
      );
    }

    if ((item.quantity || 1) > sellable) {
      throw new AppError(
        `Requested quantity for "${product.title}" exceeds available stock (${sellable} left).`,
        StatusCodes.BAD_REQUEST
      );
    }
  }

  const orderItems = cartItems.map((item) => {
    const product = item.productId as any;
    return {
      product: product._id,
      quantity: item.quantity || 1,
      price: product.price || 0,
    };
  });

  // Sales tax on the item subtotal (same admin-managed settings as auction checkout)
  const charges = calculateBuyNowCharges(orderItems, await getPlatformSettings());

  // Construct line items for Stripe Checkout
  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = cartItems.map((item) => {
    const product = item.productId as any;
    return {
      price_data: {
        currency: 'usd',
        product_data: {
          name: product.title,
          description: product.description ? product.description.substring(0, 100) : '',
          images: product.images?.[0]?.url ? [product.images[0].url] : [],
        },
        unit_amount: Math.round(product.price * 100), // convert to cents
      },
      quantity: item.quantity || 1,
    };
  });

  if (charges.salesTaxAmount > 0) {
    lineItems.push({
      price_data: {
        currency: 'usd',
        product_data: { name: `${charges.stateTaxLabel} (${charges.stateTaxRate}%)` },
        unit_amount: Math.round(charges.salesTaxAmount * 100),
      },
      quantity: 1,
    });
  }

  // Hold the stock BEFORE any Stripe session exists. If another customer already
  // holds the last unit this throws, and nobody is charged.
  const reservationItems = cartItems.map((item) => ({
    product: (item.productId as any)._id,
    quantity: item.quantity || 1,
    title: (item.productId as any).title,
  }));
  await reserveItems(reservationItems);

  const expiresAt = new Date(Date.now() + RESERVATION_MINUTES * 60 * 1000);

  let order;
  try {
    // Generate pickup credentials
    const pickupToken = crypto.randomBytes(32).toString('hex');
    const pickupCode = generatePickupCode();
    const pickupTokenHash = hashPickupToken(pickupToken);
    const pickupQrDataUrl = await createPickupQrDataUrl(pickupToken);

    // Create pending order record
    order = await Order.create({
      orderNumber: await generateOrderNumber(),
      customer: user._id,
      items: orderItems,
      subtotal: charges.subtotal,
      salesTaxAmount: charges.salesTaxAmount,
      stateTaxRate: charges.stateTaxRate,
      stateTaxLabel: charges.stateTaxLabel,
      totalAmount: charges.totalAmount,
      status: 'pending',
      reservationActive: true,
      reservationExpiresAt: expiresAt,
      pickupCode,
      pickupTokenHash,
      pickupQrDataUrl,
    });
  } catch (error) {
    await releaseItems(reservationItems);
    throw error;
  }

  // Create Stripe Checkout Session
  try {
    const stripeClient = requireStripe();
    const session = await stripeClient.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'payment',
      line_items: lineItems,
      customer_email: user.email,
      // Same window as the stock reservation; Stripe fires checkout.session.expired afterwards.
      expires_at: Math.floor(expiresAt.getTime() / 1000),
      success_url: `${config.app.frontendUrl}/orders/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${config.app.frontendUrl}/orders/cancel?session_id={CHECKOUT_SESSION_ID}`,
      metadata: {
        orderId: order._id.toString(),
        checkoutType: 'cart',
      },
    });

    order.stripeSessionId = session.id;
    await order.save();

    return { checkoutUrl: session.url };
  } catch (error: any) {
    // Stripe failed: give the stock back and mark the order failed.
    await releaseReservation(order._id, 'failed');
    throw new AppError(
      error.message || 'Failed to create Stripe checkout session.',
      StatusCodes.BAD_REQUEST
    );
  }
};

// The customer paid but the unit is no longer available (it was sold to someone else
// after this order's hold lapsed). Refund the full payment and tell the customer.
const refundUnfulfillableOrder = async (
  previous: { _id: any; status: string; items: any[]; customer: any; orderNumber: string; totalAmount: number },
  paymentIntentId: string | undefined,
) => {
  let refundId: string;
  try {
    if (!paymentIntentId) {
      throw new Error('Checkout session has no payment intent to refund');
    }
    const refund = await requireStripe().refunds.create(
      { payment_intent: paymentIntentId },
      { idempotencyKey: `order-refund-${String(previous._id)}` },
    );
    refundId = refund.id;
  } catch (error: any) {
    logger.error(
      { error: error?.message, orderId: String(previous._id) },
      'Automatic refund failed for an order whose item is no longer available',
    );
    // Undo the "paid" claim so the next webhook retry / success-page check tries again.
    await Order.updateOne({ _id: previous._id }, { $set: { status: previous.status } });
    throw new AppError(
      'Item is no longer available and the automatic refund could not be completed yet.',
      StatusCodes.BAD_GATEWAY,
    );
  }

  await Order.updateOne(
    { _id: previous._id },
    { $set: { status: 'refunded', refundId, reservationActive: false } },
  );

  try {
    const customer = await User.findById(previous.customer);
    const products = await Product.find({
      _id: { $in: previous.items.map((item) => item.product) },
    }).select('title');
    const titles = new Map(products.map((p) => [String(p._id), p.title]));

    if (customer) {
      await sendOrderRefundEmail({
        to: customer.email,
        customerName: `${customer.firstName} ${customer.lastName}`,
        orderNumber: previous.orderNumber,
        items: previous.items.map((item) => ({
          title: titles.get(String(item.product)) || 'Product',
          quantity: item.quantity,
        })),
        totalAmount: previous.totalAmount,
      });
    }
  } catch (error: any) {
    logger.error({ error: error?.message }, 'Refund succeeded but the refund email failed');
  }

  return { success: true, refunded: true };
};

const processCheckoutSessionCompleted = async (session: Stripe.Checkout.Session) => {
  const metadata = session.metadata;

  if (!(metadata && metadata.checkoutType === 'cart' && metadata.orderId)) {
    return { success: true, ignored: true };
  }

  if (session.payment_status && session.payment_status !== 'paid') {
    return { success: true, ignored: true };
  }

  const orderId = metadata.orderId;
  const paymentIntentId =
    typeof session.payment_intent === 'string'
      ? session.payment_intent
      : session.payment_intent?.id;

  // Idempotency: atomically claim the order. The webhook, the success-page
  // verification and the expiry sweeper can all reach this for the same payment, and
  // only the caller that flips the status to paid may deduct stock and send emails.
  // `cancelled`/`failed` are claimable too: the customer paid after the hold lapsed.
  const previous = await Order.findOneAndUpdate(
    { _id: orderId, status: { $in: ['pending', 'cancelled', 'failed'] } },
    {
      $set: {
        status: 'paid',
        paidAt: new Date(),
        reservationActive: false,
        stripePaymentIntentId: paymentIntentId,
      },
    },
    { new: false },
  );

  if (!previous) {
    const existing = await Order.exists({ _id: orderId });
    if (!existing) {
      throw new AppError('Order not found from webhook metadata', StatusCodes.NOT_FOUND);
    }
    return { success: true, alreadyProcessed: true };
  }

  const reservationItems = previous.items.map((item) => ({
    product: item.product,
    quantity: item.quantity,
  }));

  // The hold was released (expired / cancelled) before the payment landed. Try to
  // take the stock again; if someone else got it first, refund automatically.
  if (!previous.reservationActive) {
    try {
      await reserveItems(reservationItems);
    } catch (error: any) {
      if (error?.statusCode === StatusCodes.CONFLICT) {
        return refundUnfulfillableOrder(previous, paymentIntentId);
      }
      await Order.updateOne({ _id: orderId }, { $set: { status: previous.status } });
      throw error;
    }
  }

  // Convert the held units into a completed sale
  await commitReservedItems(reservationItems);

  const order = await Order.findById(orderId).populate('items.product');
  if (!order) {
    throw new AppError('Order not found from webhook metadata', StatusCodes.NOT_FOUND);
  }

  // Clear the customer's cart
  await Cart.deleteMany({ userId: order.customer, type: 'cart' });

  // Send Order confirmation email
  const customer = await User.findById(order.customer);
  if (customer) {
    const emailItems = order.items.map((item) => ({
      title: (item.product as any).title || 'Product',
      inventoryId: (item.product as any).inventoryId,
      quantity: item.quantity,
      price: item.price,
    }));

    await sendOrderConfirmationEmail({
      to: customer.email,
      customerName: `${customer.firstName} ${customer.lastName}`,
      orderNumber: order.orderNumber,
      items: emailItems,
      totalAmount: order.totalAmount,
      subtotal: order.subtotal,
      salesTaxAmount: order.salesTaxAmount,
      stateTaxRate: order.stateTaxRate,
      stateTaxLabel: order.stateTaxLabel,
      pickupCode: order.pickupCode,
      pickupQrDataUrl: order.pickupQrDataUrl,
      pickupDeadline: formatDay(
        buyNowDeadline(
          order.paidAt ?? new Date(),
          (await getPlatformSettings())?.buyNowPickupDays,
        ),
      ),
    });
  }

  return { success: true };
};

// Stripe tells us the checkout session timed out unpaid: give the stock back.
const processCheckoutSessionExpired = async (session: Stripe.Checkout.Session) => {
  const orderId = session.metadata?.orderId;
  if (session.metadata?.checkoutType !== 'cart' || !orderId) {
    return { success: true, ignored: true };
  }
  const released = await releaseReservation(orderId, 'cancelled');
  return { success: true, released };
};

// Customer backed out of Stripe Checkout (cancel page).
const cancelCheckout = async (email: string, sessionId: string) => {
  const user = await User.findOne({ email });
  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  const order = await Order.findOne({ stripeSessionId: sessionId, customer: user._id });
  if (!order) {
    throw new AppError('Order not found for this checkout session', StatusCodes.NOT_FOUND);
  }

  await settlePendingOrder(order._id, 'cancelled');
  const latest = await Order.findById(order._id).select('status');
  return { status: latest?.status ?? order.status };
};

// Backstop for missed webhooks: release holds whose checkout window has passed.
const releaseExpiredReservations = async () => {
  const expired = await Order.find({
    status: 'pending',
    reservationActive: true,
    reservationExpiresAt: { $lte: new Date() },
  })
    .select('_id')
    .limit(100)
    .lean();

  let released = 0;
  for (const order of expired) {
    try {
      const result = await settlePendingOrder(order._id, 'cancelled');
      if (result.released) released += 1;
    } catch (error: any) {
      logger.error(
        { error: error?.message, orderId: String(order._id) },
        'Failed to release an expired reservation',
      );
    }
  }
  return released;
};

// Confirms a Checkout Session directly with Stripe when the customer lands on the
// success page, so the order is finalized even if the webhook is late or misconfigured.
// processCheckoutSessionCompleted is idempotent, so the webhook can still arrive later.
const verifySession = async (email: string, sessionId: string) => {
  const user = await User.findOne({ email });
  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  // Only the customer who owns this checkout session can verify it.
  const order = await Order.findOne({ stripeSessionId: sessionId, customer: user._id });
  if (!order) {
    throw new AppError('Order not found for this checkout session', StatusCodes.NOT_FOUND);
  }

  // `refunded` = the customer paid, but the unit sold to someone else first and the
  // payment was automatically refunded.
  if (order.status === 'paid' || order.status === 'refunded') {
    return { status: order.status, orderNumber: order.orderNumber, alreadyProcessed: true };
  }

  let session: Stripe.Checkout.Session;
  try {
    session = await requireStripe().checkout.sessions.retrieve(sessionId);
  } catch (error: any) {
    throw new AppError(
      error?.message || 'Could not verify the checkout session with Stripe.',
      StatusCodes.BAD_GATEWAY,
    );
  }

  if (session.payment_status === 'paid') {
    await processCheckoutSessionCompleted(session);
  }

  const latest = await Order.findById(order._id).select('status orderNumber');
  return { status: latest?.status ?? order.status, orderNumber: order.orderNumber };
};

// Adds each paid order's pickup request and last day to collect.
const withPickup = async (orders: any[]) => {
  const paid = orders.filter((order) => order.status === 'paid');
  if (!paid.length) return orders;

  const settings: any = await getPlatformSettings();
  const requests = await PickupSchedule.find({ orderId: { $in: paid.map((order) => order._id) } });
  const requestByOrder = new Map(requests.map((r: any) => [String(r.orderId), r]));

  return orders.map((order) => {
    if (order.status !== 'paid') return order;
    const request: any = requestByOrder.get(String(order._id));
    return {
      ...order.toJSON(),
      pickupDeadline: buyNowDeadline(new Date(order.paidAt ?? order.createdAt), settings?.buyNowPickupDays),
      ...(request && {
        pickupAppointment: { date: request.pickupDate, time: request.pickupTime, status: request.status },
      }),
    };
  });
};

const getMyOrders = async (email: string) => {
  const user = await User.findOne({ email });
  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  return withPickup(
    await Order.find({ customer: user._id }).populate('items.product').sort({ createdAt: -1 }),
  );
};

const getAllOrders = async () => {
  return withPickup(
    await Order.find()
      .populate('customer', 'firstName lastName email phone')
      .populate('items.product')
      .sort({ createdAt: -1 }),
  );
};

const orderService = {
  checkout,
  getCheckoutPreview,
  cancelCheckout,
  releaseExpiredReservations,
  verifySession,
  processCheckoutSessionCompleted,
  processCheckoutSessionExpired,
  getMyOrders,
  getAllOrders,
};

export default orderService;
