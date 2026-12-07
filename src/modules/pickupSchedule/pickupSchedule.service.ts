import { StatusCodes } from 'http-status-codes';
import AppError from '../../errors/AppError';
import Auction from '../auction/auction.model';
import PickupSchedule from './pickupSchedule.model';
import AuctionProduct from '../AuctionProduct/AuctionProduct.model';
import { User } from '../user/user.model';

const getAuctionPickupSchedule = async (auctionId: string) => {
  const auction = await Auction.findById(auctionId);
  if (!auction) {
    throw new Error('Auction not found');
  }
  return auction.pickupSchedule;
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
  // Validate pickup date
  // -----------------------------
  const selectedDate = new Date(pickupDate);
  const startDate = new Date(schedule.startDate);
  const endDate = new Date(schedule.endDate);

  // Compare only date portion
  selectedDate.setHours(0, 0, 0, 0);
  startDate.setHours(0, 0, 0, 0);
  endDate.setHours(0, 0, 0, 0);

  if (selectedDate < startDate || selectedDate > endDate) {
    throw new AppError(
      'Selected pickup date is outside the allowed schedule.',
      StatusCodes.BAD_REQUEST,
    );
  }

  // -----------------------------
  // Validate pickup time
  // -----------------------------
  const [hour, minute] = pickupTime.split(':').map(Number);
  const selectedMinutes = hour * 60 + minute;

  const [startHour, startMinute] = schedule.dailyStartTime.split(':').map(Number);
  const [endHour, endMinute] = schedule.dailyEndTime.split(':').map(Number);

  const startMinutes = startHour * 60 + startMinute;
  const endMinutes = endHour * 60 + endMinute;

  let isValidTime = false;

  if (startMinutes <= endMinutes) {
    // Same-day schedule
    isValidTime = selectedMinutes >= startMinutes && selectedMinutes <= endMinutes;
  } else {
    // Overnight schedule
    isValidTime = selectedMinutes >= startMinutes || selectedMinutes <= endMinutes;
  }

  if (!isValidTime) {
    throw new AppError(
      'Selected pickup time is outside the allowed schedule.',
      StatusCodes.BAD_REQUEST,
    );
  }

  // -----------------------------
  // Find the auction product (lot) this request is for
  // -----------------------------
  // A winner can win several lots in one auction. When the client says which product
  // the request is for, use that lot; otherwise pick the first paid lot that does not
  // have an active request yet.
  const wonLots = await AuctionProduct.find({
    auctionId,
    'highestBid.bidder': userId,
    ...(productId ? { productId } : {}),
  });

  if (!wonLots.length) {
    throw new AppError('You are not the winner of this auction.', StatusCodes.NOT_FOUND);
  }

  // Optional: Payment check
  const paidLots = wonLots.filter((lot) => lot.paymentStatus === 'paid');
  if (!paidLots.length) {
    throw new AppError(
      'Please complete payment before requesting pickup.',
      StatusCodes.BAD_REQUEST,
    );
  }

  const existingRequests = await PickupSchedule.find({
    userId,
    auctionId,
    auctionProductId: { $in: paidLots.map((lot) => lot._id) },
  });
  const requestByLot = new Map(
    existingRequests.map((request) => [request.auctionProductId.toString(), request]),
  );

  const isResubmittable = (status?: string) => status === 'rejected' || status === 'cancelled';

  const auctionProduct =
    paidLots.find((lot) => !requestByLot.has(lot._id.toString())) ??
    paidLots.find((lot) => isResubmittable(requestByLot.get(lot._id.toString())?.status));

  if (!auctionProduct) {
    throw new AppError('Pickup request already exists.', StatusCodes.CONFLICT);
  }

  // A rejected or cancelled request can be re-submitted with a new slot.
  const existingRequest = requestByLot.get(auctionProduct._id.toString());
  if (existingRequest) {
    existingRequest.pickupDate = pickupDate;
    existingRequest.pickupTime = pickupTime;
    existingRequest.status = 'requested';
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
  });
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
  await schedule.save();

  await AuctionProduct.updateOne(
    { _id: schedule.auctionProductId },
    { pickupStatus: LOT_PICKUP_STATUS[status] },
  );

  // Return the fully populated record, so the admin screen keeps showing
  // customer/product details after a status change.
  return await populateAdminSchedule(PickupSchedule.findById(id));
};

const pickupScheduleService = {
  getAuctionPickupSchedule,
  requestForPickupSchedule,
  getAllPickupSchedules,
  getMyRequestForPickupProduct,
  updatePickupScheduleStatus,
};

export default pickupScheduleService;
