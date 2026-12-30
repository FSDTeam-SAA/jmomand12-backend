import { StatusCodes } from 'http-status-codes';
import AppError from '../../errors/AppError';
import Auction from '../auction/auction.model';
import PickupSchedule from './pickupSchedule.model';
import AuctionProduct from '../AuctionProduct/AuctionProduct.model';
import Product from '../product/product.model';
import { User } from '../user/user.model';
import Settings from '../settings/settings.model';
import sendEmail from '../../utils/sendEmail';
import Order from '../order/order.model';
import { buyNowPickupOptions, formatDay, pickupOptions, todayInWarehouse } from '../../utils/pickupDays';

const getAuctionPickupSchedule = async (auctionId: string) => {
  const auction = await Auction.findById(auctionId);
  if (!auction) {
    throw new Error('Auction not found');
  }
  return auction.pickupSchedule;
};

type FeeStatus = 'none' | 'proposed' | 'due' | 'collected' | 'waived';

const NO_FEE = {
  isAlternativeDate: false,
  feePercent: 0,
  feeAmount: 0,
  feeStatus: 'none' as FeeStatus,
};

// Warehouse hold fee: charged once per order when the customer needs a pickup date
// after the original window closes. The base is the winning bid only (no buyer premium,
// tax or card fees). Once a fee has been approved for an order, later reschedules carry
// the same fee forward instead of adding a new one.
const resolveHoldFee = async ({
  auctionProduct,
  isAfterWindow,
}: {
  auctionProduct: any;
  isAfterWindow: boolean;
}) => {
  const earlier = await PickupSchedule.findOne({
    auctionProductId: auctionProduct._id,
    isAlternativeDate: true,
    feeAmount: { $gt: 0 },
  })
    .sort({ createdAt: 1 })
    .select('feePercent feeAmount feeStatus');

  if (earlier && ['due', 'collected', 'waived'].includes(earlier.feeStatus)) {
    return {
      isAlternativeDate: true,
      feePercent: earlier.feePercent,
      feeAmount: earlier.feeAmount,
      feeStatus: earlier.feeStatus as FeeStatus,
    };
  }

  if (!isAfterWindow) return NO_FEE;

  const settings = await Settings.findOne({ key: 'platform' })
    .select('latePickupFeePercent')
    .lean();
  const feePercent = settings?.latePickupFeePercent ?? 10;
  const baseAmount = auctionProduct.highestBid?.amount ?? auctionProduct.soldPrice ?? 0;
  const feeAmount = Math.round(baseAmount * feePercent) / 100;

  return {
    isAlternativeDate: true,
    feePercent,
    feeAmount,
    feeStatus: (feeAmount > 0 ? 'proposed' : 'none') as FeeStatus,
  };
};

const isResubmittable = (status?: string) => status === 'rejected' || status === 'cancelled';

// A winner can win several lots in one auction. When the client says which product the
// request is for, use that lot; otherwise pick the first paid lot that does not have an
// active request yet (or whose request was rejected/cancelled and can be re-submitted).
const findLotForPickupRequest = async ({
  userId,
  auctionId,
  productId,
}: {
  userId: string;
  auctionId: string;
  productId?: string;
}) => {
  const wonLots = await AuctionProduct.find({
    auctionId,
    'highestBid.bidder': userId,
    ...(productId ? { productId } : {}),
  });

  if (!wonLots.length) {
    throw new AppError('You are not the winner of this auction.', StatusCodes.NOT_FOUND);
  }

  const paidLots = wonLots.filter((lot) => lot.paymentStatus === 'paid');
  if (!paidLots.length) {
    throw new AppError(
      'Please complete payment before requesting pickup.',
      StatusCodes.BAD_REQUEST,
    );
  }

  const openLots = paidLots.filter((lot) => lot.pickupStatus !== 'completed');
  if (!openLots.length) {
    throw new AppError('This item has already been picked up.', StatusCodes.CONFLICT);
  }

  const existingRequests = await PickupSchedule.find({
    userId,
    auctionId,
    auctionProductId: { $in: openLots.map((lot) => lot._id) },
  });
  const requestByLot = new Map(
    existingRequests.map((request) => [String(request.auctionProductId), request]),
  );

  const auctionProduct =
    openLots.find((lot) => !requestByLot.has(lot._id.toString())) ??
    openLots.find((lot) => isResubmittable(requestByLot.get(lot._id.toString())?.status));

  if (!auctionProduct) {
    throw new AppError('Pickup request already exists.', StatusCodes.CONFLICT);
  }

  return { auctionProduct, existingRequest: requestByLot.get(auctionProduct._id.toString()) };
};

const getSettings = () =>
  Settings.findOne({ key: 'platform' })
    .select(
      'pickupDays pickupSlotMinutes pickupClosedDates buyNowPickupDays buyNowPickupStartTime buyNowPickupEndTime',
    )
    .lean();

// The calendar offered for one auction: admin settings for days and slots, the auction
// for daily hours.
const optionsFor = async (auction: any) => {
  const schedule = auction?.pickupSchedule;
  if (!schedule) {
    throw new AppError('Pickup schedule is not available.', StatusCodes.BAD_REQUEST);
  }
  const settings: any = await getSettings();
  return pickupOptions({
    closedAt: new Date(auction.endsAt),
    dailyStartTime: schedule.dailyStartTime,
    dailyEndTime: schedule.dailyEndTime,
    pickupDays: settings?.pickupDays,
    slotMinutes: settings?.pickupSlotMinutes,
    closedDates: settings?.pickupClosedDates,
  });
};

const optionsForOrder = async (order: any) =>
  buyNowPickupOptions({
    paidAt: new Date(order.paidAt ?? order.createdAt),
    settings: (await getSettings()) as any,
  });

// Without a userId (admin) any order can be read.
const findOrder = async (orderId: string, userId?: string) => {
  const order: any = await Order.findOne({ _id: orderId, ...(userId ? { customer: userId } : {}) });
  if (!order) {
    throw new AppError('Order not found', StatusCodes.NOT_FOUND);
  }
  return order;
};

const auctionOptions = async (auctionId: string) => {
  const auction = await Auction.findById(auctionId);
  if (!auction) {
    throw new AppError('Auction not found', StatusCodes.NOT_FOUND);
  }
  return optionsFor(auction);
};

const getPickupOptions = async (
  target: string | { orderId: string; userId?: string },
) => {
  const { regularDates, lateDates, deadline, timesFor } =
    typeof target === 'string'
      ? await auctionOptions(target)
      : await optionsForOrder(await findOrder(target.orderId, target.userId));
  const times = Object.fromEntries(
    [...regularDates, ...lateDates].map((date) => [date, timesFor(date)]),
  );
  return { regularDates, lateDates, deadline, times };
};

const formatSlot = (time: string) => {
  const [hour, minute] = time.split(':').map(Number);
  return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
};

const EMAIL_SUBJECTS: Record<string, string> = {
  approved: 'Your pickup appointment is confirmed',
  rescheduled: 'Your pickup appointment was rescheduled',
  rejected: 'Your pickup request was declined',
  cancelled: 'Your pickup appointment was cancelled',
};

// A mail problem must never undo the admin's decision.
const notifyCustomer = async (id: string, kind: string) => {
  if (!EMAIL_SUBJECTS[kind]) return;
  try {
    const request: any = await populateAdminSchedule(PickupSchedule.findById(id));
    const to = request?.userId?.email;
    if (!to) return;
    const item = request.orderId
      ? (request.orderId.items ?? [])
          .map((i: any) => `${i.product?.title || 'Item'} x ${i.quantity} (${i.product?.inventoryId || '-'})`)
          .join(', ')
      : `${request.auctionProductId?.productId?.title || 'Auction item'} (${request.auctionProductId?.productId?.inventoryId || '-'})`;
    const when = `${formatDay(request.pickupDate)} at ${formatSlot(request.pickupTime)}`;
    const confirmed = kind === 'approved' || kind === 'rescheduled';
    const fee =
      confirmed && request.feeStatus === 'due'
        ? `<p>A late pickup fee of $${Number(request.feeAmount).toFixed(2)} is collected at the warehouse.</p>`
        : '';

    await sendEmail({
      to,
      subject: EMAIL_SUBJECTS[kind],
      html: `
        <div style="font-family: Arial, sans-serif; line-height:1.6;">
          <p>Hello ${request.userId.firstName || ''},</p>
          <p>${EMAIL_SUBJECTS[kind]}.</p>
          <p><strong>Item:</strong> ${item}</p>
          <p><strong>${confirmed ? 'Pickup' : 'Requested time'}:</strong> ${when}</p>
          ${fee}
          <p>${confirmed ? 'Please bring your pickup code.' : 'You can choose another time from your customer dashboard.'}</p>
        </div>`,
    });
  } catch (error) {
    console.error('Pickup email failed', error);
  }
};

const requestForOrder = async ({
  userId,
  orderId,
  pickupDate,
  pickupTime,
}: {
  userId: string;
  orderId: string;
  pickupDate: string;
  pickupTime: string;
}) => {
  const order = await findOrder(orderId, userId);
  if (order.status !== 'paid') {
    throw new AppError('Please complete payment before requesting pickup.', StatusCodes.BAD_REQUEST);
  }
  if (order.pickedUpAt) {
    throw new AppError('This order has already been picked up.', StatusCodes.CONFLICT);
  }

  const { regularDates, deadline, timesFor } = await optionsForOrder(order);
  if (!regularDates.includes(pickupDate)) {
    throw new AppError(
      `Please choose one of the offered pickup dates. Online booking for this order is open until ${formatDay(deadline)}.`,
      StatusCodes.BAD_REQUEST,
    );
  }
  if (!timesFor(pickupDate).includes(pickupTime)) {
    throw new AppError('Please choose one of the offered pickup time slots.', StatusCodes.BAD_REQUEST);
  }

  const existing = await PickupSchedule.findOne({ orderId: order._id });
  if (existing) {
    if (!isResubmittable(existing.status)) {
      throw new AppError('Pickup request already exists.', StatusCodes.CONFLICT);
    }
    existing.set({ pickupDate, pickupTime, status: 'requested' });
    await existing.save();
    return existing;
  }
  return PickupSchedule.create({
    userId,
    orderId: order._id,
    pickupDate,
    pickupTime,
    status: 'requested',
  });
};

const requestForPickupSchedule = async ({
  userId,
  auctionId,
  orderId,
  productId,
  pickupDate,
  pickupTime,
}: {
  userId: string;
  auctionId?: string;
  orderId?: string;
  productId?: string;
  pickupDate: string;
  pickupTime: string;
}) => {
  if (orderId) return requestForOrder({ userId, orderId: String(orderId), pickupDate, pickupTime });
  if (!auctionId) {
    throw new AppError('auctionId or orderId is required', StatusCodes.BAD_REQUEST);
  }

  // Find auction
  const auction = await Auction.findById(auctionId);

  if (!auction) {
    throw new AppError('Auction not found', StatusCodes.NOT_FOUND);
  }

  const { auctionProduct, existingRequest } = await findLotForPickupRequest({
    userId,
    auctionId,
    productId,
  });

  const { regularDates, lateDates, deadline, timesFor } = await optionsFor(auction);
  const isAfterWindow = lateDates.includes(pickupDate);

  if (!isAfterWindow && !regularDates.includes(pickupDate)) {
    throw new AppError(
      `Please choose one of the offered pickup dates. Items are held until ${formatDay(deadline)}.`,
      StatusCodes.BAD_REQUEST,
    );
  }
  if (!timesFor(pickupDate).includes(pickupTime)) {
    throw new AppError('Please choose one of the offered pickup time slots.', StatusCodes.BAD_REQUEST);
  }

  const fee = await resolveHoldFee({ auctionProduct, isAfterWindow });

  // A rejected or cancelled request can be re-submitted with a new slot.
  if (existingRequest) {
    existingRequest.pickupDate = pickupDate;
    existingRequest.pickupTime = pickupTime;
    existingRequest.status = 'requested';
    existingRequest.set(fee);
    await existingRequest.save();
    return existingRequest;
  }

  // Create pickup request
  return await PickupSchedule.create({
    userId,
    auctionId,
    auctionProductId: auctionProduct._id,
    pickupDate,
    pickupTime,
    status: 'requested',
    ...fee,
  });
};

// Shown to the customer before they confirm an alternate date.
const getPickupFeePreview = async ({
  userId,
  auctionId,
  productId,
  pickupDate,
}: {
  userId: string;
  auctionId: string;
  productId?: string;
  pickupDate: string;
}) => {
  const auction = await Auction.findById(auctionId);
  if (!auction?.pickupSchedule) {
    throw new AppError('Pickup schedule is not available.', StatusCodes.BAD_REQUEST);
  }

  const { lateDates } = await optionsFor(auction);
  const isAfterWindow = lateDates.includes(pickupDate);
  const { auctionProduct } = await findLotForPickupRequest({ userId, auctionId, productId });
  const fee = await resolveHoldFee({ auctionProduct, isAfterWindow });

  return {
    applies: fee.feeAmount > 0,
    feePercent: fee.feePercent,
    feeAmount: fee.feeAmount,
    carriedForward: fee.feeStatus === 'due' || fee.feeStatus === 'collected' || fee.feeStatus === 'waived',
  };
};

const populateAdminSchedule = (query: any) =>
  query
    .populate('userId', 'firstName lastName email phone image')
    .populate('auctionId', 'auctionId title status')
    .populate({
      path: 'auctionProductId',
      populate: {
        path: 'productId',
        select: 'title inventoryId images category categoryImage condition price',
      },
    })
    .populate({
      path: 'orderId',
      select: 'orderNumber totalAmount status paidAt pickedUpAt items',
      populate: {
        path: 'items.product',
        select: 'title inventoryId images category categoryImage condition price',
      },
    });

const getAllPickupSchedules = async () => {
  return await populateAdminSchedule(PickupSchedule.find()).sort({ createdAt: -1 });
};

const getMyRequestForPickupProduct = async (email: string) => {
  // Find the user by email
  const user = await User.findOne({ email });

  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  // Buy Now requests are returned with the order itself (GET /orders/me).
  return await PickupSchedule.find({ userId: user._id, orderId: null })
    .populate('userId', 'firstName lastName email image')
    .populate('auctionId', 'auctionId title status')
    .populate({
      path: 'auctionProductId',
      populate: {
        path: 'productId',
        select: 'title inventoryId',
      },
    })
    .sort({ createdAt: -1 });
};

const ALLOWED_STATUSES = ['requested', 'approved', 'rejected', 'completed', 'cancelled'] as const;

// Keeps the auction lot's pickupStatus (shown in the customer's bid dashboard) in step
// with the admin's decision on the request.
const LOT_PICKUP_STATUS: Record<string, 'pending' | 'scheduled' | 'completed'> = {
  requested: 'pending',
  approved: 'scheduled',
  rejected: 'pending',
  cancelled: 'pending',
  completed: 'completed',
};

// Same for the item's status in the admin inventory list.
const ITEM_PICKUP_STATUS: Record<string, 'ready_for_pickup' | 'pickup_scheduled' | 'completed'> = {
  requested: 'ready_for_pickup',
  approved: 'pickup_scheduled',
  rejected: 'ready_for_pickup',
  cancelled: 'ready_for_pickup',
  completed: 'completed',
};

const syncPickupStatus = async (auctionProductId: any, status: string) => {
  const lot = await AuctionProduct.findByIdAndUpdate(auctionProductId, {
    pickupStatus: LOT_PICKUP_STATUS[status],
  });
  if (lot) {
    await Product.updateOne(
      { _id: lot.productId },
      { inventoryStatus: ITEM_PICKUP_STATUS[status] },
    );
  }
};

// Buy Now orders have no auction lot; collection is recorded on the order.
const syncStatus = async (schedule: any, status: string) => {
  if (!schedule.orderId) return syncPickupStatus(schedule.auctionProductId, status);
  if (status === 'completed') {
    await Order.updateOne(
      { _id: schedule.orderId, pickedUpAt: null },
      { $set: { pickedUpAt: new Date() } },
    );
  }
};

const assertOrderNotCollected = async (schedule: any) => {
  if (!schedule.orderId) return;
  const order: any = await Order.findById(schedule.orderId);
  if (order?.pickedUpAt) {
    throw new AppError('This order has already been picked up.', StatusCodes.CONFLICT);
  }
};

const updatePickupScheduleStatus = async (id: string, status: string) => {
  if (!ALLOWED_STATUSES.includes(status as (typeof ALLOWED_STATUSES)[number])) {
    throw new AppError(
      `Invalid status. Allowed values: ${ALLOWED_STATUSES.join(', ')}`,
      StatusCodes.BAD_REQUEST,
    );
  }

  const schedule = await PickupSchedule.findById(id);

  if (!schedule) {
    throw new AppError('Pickup schedule not found.', StatusCodes.NOT_FOUND);
  }

  // Prevent moving back to Requested after Approval
  if (schedule.status === 'approved' && status === 'requested') {
    throw new AppError(
      'Approved requests cannot be changed back to Requested.',
      StatusCodes.BAD_REQUEST,
    );
  }

  if (status !== 'completed') await assertOrderNotCollected(schedule);

  const changed = schedule.status !== status;
  schedule.status = status as (typeof ALLOWED_STATUSES)[number];

  // The hold fee becomes payable once the first alternate date is approved.
  if (status === 'approved' && schedule.feeStatus === 'proposed') {
    schedule.feeStatus = 'due';
  }
  await schedule.save();

  await syncStatus(schedule, status);
  if (changed) await notifyCustomer(id, status);

  // Return the fully populated record, so the admin screen keeps showing
  // customer/product details after a status change.
  return await populateAdminSchedule(PickupSchedule.findById(id));
};

// Staff may move a pickup to any upcoming date and time; the new slot is confirmed.
const reschedulePickup = async (id: string, pickupDate: string, pickupTime: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pickupDate || '') || !/^\d{2}:\d{2}$/.test(pickupTime || '')) {
    throw new AppError('Please choose a pickup date and time.', StatusCodes.BAD_REQUEST);
  }
  if (pickupDate < todayInWarehouse()) {
    throw new AppError('Pickup date cannot be in the past.', StatusCodes.BAD_REQUEST);
  }

  const schedule = await PickupSchedule.findById(id);
  if (!schedule) {
    throw new AppError('Pickup schedule not found.', StatusCodes.NOT_FOUND);
  }
  if (schedule.status === 'completed') {
    throw new AppError('This item has already been picked up.', StatusCodes.BAD_REQUEST);
  }

  await assertOrderNotCollected(schedule);

  // Moving past the weekend adds the late fee unless one already applies. Auctions only.
  if (!schedule.orderId && !['due', 'collected', 'waived'].includes(schedule.feeStatus)) {
    const auction: any = await Auction.findById(schedule.auctionId);
    const { lateDates, deadline } = await optionsFor(auction);
    const [lot] = await AuctionProduct.find({ _id: schedule.auctionProductId });
    const isAfterWindow = lateDates.includes(pickupDate) || pickupDate > deadline;
    const fee = await resolveHoldFee({ auctionProduct: lot, isAfterWindow });
    schedule.set({ ...fee, feeStatus: fee.feeStatus === 'proposed' ? 'due' : fee.feeStatus });
  }

  schedule.pickupDate = pickupDate;
  schedule.pickupTime = pickupTime;
  schedule.status = 'approved';
  await schedule.save();

  await syncStatus(schedule, 'approved');
  await notifyCustomer(id, 'rescheduled');

  return await populateAdminSchedule(PickupSchedule.findById(id));
};

const FEE_STATUSES = ['due', 'collected', 'waived'] as const;

// Staff mark the hold fee as collected at pickup, or waive it. The fee is once per order,
// so the new status is applied to every request of the same order.
const updatePickupFeeStatus = async (id: string, feeStatus: string) => {
  if (!FEE_STATUSES.includes(feeStatus as (typeof FEE_STATUSES)[number])) {
    throw new AppError(
      `Invalid fee status. Allowed values: ${FEE_STATUSES.join(', ')}`,
      StatusCodes.BAD_REQUEST,
    );
  }

  const schedule = await PickupSchedule.findById(id);
  if (!schedule) {
    throw new AppError('Pickup schedule not found.', StatusCodes.NOT_FOUND);
  }

  if (!schedule.isAlternativeDate || !(schedule.feeAmount > 0)) {
    throw new AppError('This pickup request has no fee.', StatusCodes.BAD_REQUEST);
  }

  if (feeStatus !== 'waived' && schedule.feeStatus === 'proposed') {
    throw new AppError(
      'Approve the pickup request before collecting its fee.',
      StatusCodes.BAD_REQUEST,
    );
  }

  await PickupSchedule.updateMany(
    {
      auctionProductId: schedule.auctionProductId,
      isAlternativeDate: true,
      feeAmount: { $gt: 0 },
    },
    { feeStatus },
  );

  return await populateAdminSchedule(PickupSchedule.findById(id));
};

const pickupScheduleService = {
  getAuctionPickupSchedule,
  requestForPickupSchedule,
  getAllPickupSchedules,
  getMyRequestForPickupProduct,
  updatePickupScheduleStatus,
  updatePickupFeeStatus,
  getPickupFeePreview,
  getPickupOptions,
  reschedulePickup,
};

export default pickupScheduleService;
