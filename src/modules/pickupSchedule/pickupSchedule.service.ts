import { StatusCodes } from 'http-status-codes';
import AppError from '../../errors/AppError';
import Auction from '../auction/auction.model';
import PickupSchedule from './pickupSchedule.model';
import AuctionProduct from '../AuctionProduct/AuctionProduct.model';
import Product from '../product/product.model';
import { User } from '../user/user.model';
import Settings from '../settings/settings.model';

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
    existingRequests.map((request) => [request.auctionProductId.toString(), request]),
  );

  const auctionProduct =
    openLots.find((lot) => !requestByLot.has(lot._id.toString())) ??
    openLots.find((lot) => isResubmittable(requestByLot.get(lot._id.toString())?.status));

  if (!auctionProduct) {
    throw new AppError('Pickup request already exists.', StatusCodes.CONFLICT);
  }

  return { auctionProduct, existingRequest: requestByLot.get(auctionProduct._id.toString()) };
};

// Dates are compared by calendar day only.
const startOfDay = (value: string | Date) => {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date;
};

const requestForPickupSchedule = async ({
  userId,
  auctionId,
  productId,
  pickupDate,
  pickupTime,
}: {
  userId: string;
  auctionId: string;
  productId?: string;
  pickupDate: string;
  pickupTime: string;
}) => {
  // Find auction
  const auction = await Auction.findById(auctionId);

  if (!auction) {
    throw new AppError('Auction not found', StatusCodes.NOT_FOUND);
  }

  const schedule = auction.pickupSchedule;

  if (!schedule) {
    throw new AppError('Pickup schedule is not available.', StatusCodes.BAD_REQUEST);
  }

  // -----------------------------
  // Validate pickup date / time
  // -----------------------------
  const selectedDate = startOfDay(pickupDate);

  if (Number.isNaN(selectedDate.getTime())) {
    throw new AppError('Please choose a valid pickup date.', StatusCodes.BAD_REQUEST);
  }

  if (selectedDate < startOfDay(new Date())) {
    throw new AppError('Pickup date cannot be in the past.', StatusCodes.BAD_REQUEST);
  }

  // A date after the original window closes is allowed but carries the hold fee.
  const isAfterWindow = selectedDate > startOfDay(schedule.endDate);

  const [hour, minute] = pickupTime.split(':').map(Number);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) {
    throw new AppError('Please choose a valid pickup time.', StatusCodes.BAD_REQUEST);
  }
  const selectedMinutes = hour * 60 + minute;

  const [startHour, startMinute] = schedule.dailyStartTime.split(':').map(Number);
  const [endHour, endMinute] = schedule.dailyEndTime.split(':').map(Number);

  const startMinutes = startHour * 60 + startMinute;
  const endMinutes = endHour * 60 + endMinute;

  const isValidTime =
    startMinutes <= endMinutes
      ? selectedMinutes >= startMinutes && selectedMinutes <= endMinutes
      : selectedMinutes >= startMinutes || selectedMinutes <= endMinutes;

  if (!isValidTime) {
    throw new AppError(
      'Selected pickup time is outside the daily pickup hours.',
      StatusCodes.BAD_REQUEST,
    );
  }

  const { auctionProduct, existingRequest } = await findLotForPickupRequest({
    userId,
    auctionId,
    productId,
  });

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

  const selectedDate = startOfDay(pickupDate);
  if (Number.isNaN(selectedDate.getTime())) {
    throw new AppError('Please choose a valid pickup date.', StatusCodes.BAD_REQUEST);
  }

  const isAfterWindow = selectedDate > startOfDay(auction.pickupSchedule.endDate);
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

  return await PickupSchedule.find({ userId: user._id })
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

  schedule.status = status as (typeof ALLOWED_STATUSES)[number];

  // The hold fee becomes payable once the first alternate date is approved.
  if (status === 'approved' && schedule.feeStatus === 'proposed') {
    schedule.feeStatus = 'due';
  }
  await schedule.save();

  const lot = await AuctionProduct.findByIdAndUpdate(schedule.auctionProductId, {
    pickupStatus: LOT_PICKUP_STATUS[status],
  });
  if (lot) {
    await Product.updateOne(
      { _id: lot.productId },
      { inventoryStatus: ITEM_PICKUP_STATUS[status] },
    );
  }

  // Return the fully populated record, so the admin screen keeps showing
  // customer/product details after a status change.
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
};

export default pickupScheduleService;
