import crypto from 'crypto';
import { StatusCodes } from 'http-status-codes';
import AppError from '../../errors/AppError';
import AuctionProduct from '../AuctionProduct/AuctionProduct.model';
import Order from '../order/order.model';
import { PickupAppointment } from '../pickup/pickup.model';
import PickupSchedule from '../pickupSchedule/pickupSchedule.model';
import Product from '../product/product.model';
import { User } from '../user/user.model';
import Invoice from './invoice.model';

// Warehouse hand-over for both kinds of purchase: auction invoices and Buy Now orders.

// Staff type the pickup code, or scan the QR code, which "types" the whole web address.
const matchFor = (input: unknown) => {
  const raw = typeof input === 'string' ? input.trim() : '';
  const fromLink = raw.match(/[?&](?:token|code)=([^&#\s]+)/i);
  const value = fromLink ? decodeURIComponent(fromLink[1]) : raw;
  if (!value) {
    throw new AppError('Enter a pickup code or scan the QR code', StatusCodes.BAD_REQUEST);
  }

  // Tokens are lowercase hex; a scanner with caps lock on must still match.
  const tokenHash = crypto.createHash('sha256').update(value.toLowerCase()).digest('hex');
  return { $or: [{ pickupTokenHash: tokenHash }, { pickupCode: value.toUpperCase() }] };
};

const customerSummary = (customer: any) => ({
  name: [customer?.firstName, customer?.lastName].filter(Boolean).join(' '),
  email: customer?.email,
  phone: customer?.phone,
});

const refusalReason = (status: string, pickedUp: boolean) => {
  if (status !== 'paid') {
    return `Not paid (${status.replace(/_/g, ' ')}). Do not hand over.`;
  }
  return pickedUp ? 'Already picked up. Do not hand over again.' : undefined;
};

const findPurchase = async (input: unknown) => {
  const match = matchFor(input);

  const invoice: any = await Invoice.findOne(match).populate('customer').populate('product');
  if (invoice) {
    const lot: any = await AuctionProduct.findOne({
      auctionId: invoice.auction,
      productId: invoice.product?._id,
    });
    // The pickup screens record completion on the lot or appointment, not the invoice.
    const pickedUp = Boolean(
      invoice.pickedUpAt ||
        lot?.pickupStatus === 'completed' ||
        (await PickupAppointment.exists({
          invoices: invoice._id,
          status: { $in: ['picked_up', 'completed'] },
        })),
    );
    const feeRequest: any = lot
      ? await PickupSchedule.findOne({ auctionProductId: lot._id, feeStatus: 'due' })
      : null;
    const reason = refusalReason(invoice.status, pickedUp);

    return {
      doc: invoice,
      lot,
      view: {
        type: 'auction' as const,
        reference: invoice.invoiceNumber,
        status: invoice.status,
        pickupCode: invoice.pickupCode,
        customer: customerSummary(invoice.customer),
        items: [
          { title: invoice.product?.title, inventoryId: invoice.inventoryId, quantity: 1 },
        ],
        canHandOver: !reason,
        reason,
        pickedUpAt: invoice.pickedUpAt as Date | undefined,
        lateFeeDue: feeRequest?.feeAmount ?? 0,
      },
    };
  }

  const order: any = await Order.findOne(match).populate('customer').populate('items.product');
  if (!order) {
    throw new AppError('Invalid pickup QR or pickup code', StatusCodes.NOT_FOUND);
  }
  const reason = refusalReason(order.status, Boolean(order.pickedUpAt));

  return {
    doc: order,
    lot: null,
    view: {
      type: 'buy_now' as const,
      reference: order.orderNumber,
      status: order.status,
      pickupCode: order.pickupCode,
      customer: customerSummary(order.customer),
      items: order.items.map((item: any) => ({
        title: item.product?.title,
        inventoryId: item.product?.inventoryId,
        quantity: item.quantity,
      })),
      canHandOver: !reason,
      reason,
      pickedUpAt: order.pickedUpAt as Date | undefined,
      lateFeeDue: 0,
    },
  };
};

const lookupPickup = async (input: unknown) => (await findPurchase(input)).view;

const confirmPickup = async (input: unknown, adminEmail: string) => {
  const admin = await User.findOne({ email: adminEmail });
  if (!admin) {
    throw new AppError('Admin account not found', StatusCodes.FORBIDDEN);
  }

  const { doc, lot, view } = await findPurchase(input);
  if (!view.canHandOver) {
    throw new AppError(view.reason as string, StatusCodes.CONFLICT);
  }

  // Claim atomically so two staff cannot both hand the same purchase over.
  const model: any = view.type === 'auction' ? Invoice : Order;
  const pickedUpAt = new Date();
  const claimed = await model.findOneAndUpdate(
    { _id: doc._id, status: 'paid', pickedUpAt: null },
    { $set: { pickedUpAt, pickedUpBy: admin._id } },
    { new: true },
  );
  if (!claimed) {
    throw new AppError('Already picked up. Do not hand over again.', StatusCodes.CONFLICT);
  }

  if (lot) {
    await AuctionProduct.updateOne({ _id: lot._id }, { pickupStatus: 'completed' });
    await Product.updateOne({ _id: lot.productId }, { inventoryStatus: 'completed' });
    await PickupSchedule.updateMany({ auctionProductId: lot._id }, { status: 'completed' });
  } else if (view.type === 'buy_now') {
    await PickupSchedule.updateMany({ orderId: doc._id }, { status: 'completed' });
  }

  return {
    ...view,
    canHandOver: false,
    reason: 'Already picked up. Do not hand over again.',
    pickedUpAt,
  };
};

const handoverService = { lookupPickup, confirmPickup };

export default handoverService;
