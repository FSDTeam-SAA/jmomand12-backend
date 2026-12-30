import { StatusCodes } from 'http-status-codes';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import pickupScheduleService from './pickupSchedule.service';
import AppError from '../../errors/AppError';
import { User } from '../user/user.model';
import { USER_ROLE } from '../user/user.constant';

const getAuctionPickupSchedule = catchAsync(async (req, res) => {
  const { auctionId } = req.params;
  const result = await pickupScheduleService.getAuctionPickupSchedule(auctionId as string);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Schedule retrieved successfully.',
    data: result,
  });
});

const requestForPickupSchedule = catchAsync(async (req, res) => {
  const { email, role } = req.user;
  const user = await User.findOne({ email }).select('_id');

  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  // Customers can only request pickups for themselves; the userId in the body is
  // honored for admins only (e.g. booking on a customer's behalf).
  const userId = role === USER_ROLE.ADMIN && req.body.userId ? req.body.userId : user._id.toString();

  const result = await pickupScheduleService.requestForPickupSchedule({
    ...req.body,
    userId,
  });

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Schedule requested successfully.',
    data: result,
  });
});

const getAllPickupSchedules = catchAsync(async (req, res) => {
  const result = await pickupScheduleService.getAllPickupSchedules();

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Schedules retrieved successfully.',
    data: result,
  });
});

const getMyRequestForPickupProduct = catchAsync(async (req, res) => {
  const { email } = req.user;
  const result = await pickupScheduleService.getMyRequestForPickupProduct(email);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'My pickup requests retrieved successfully.',
    data: result,
  });
});

const updatePickupScheduleStatus = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  const result = await pickupScheduleService.updatePickupScheduleStatus(
    id as string,
    status as string,
  );

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Schedule updated successfully.',
    data: result,
  });
});

const getPickupFeePreview = catchAsync(async (req, res) => {
  const { email } = req.user;
  const user = await User.findOne({ email }).select('_id');

  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  const { auctionId, productId, pickupDate } = req.query;

  if (typeof auctionId !== 'string' || typeof pickupDate !== 'string') {
    throw new AppError('auctionId and pickupDate are required', StatusCodes.BAD_REQUEST);
  }

  const result = await pickupScheduleService.getPickupFeePreview({
    userId: user._id.toString(),
    auctionId,
    productId: typeof productId === 'string' ? productId : undefined,
    pickupDate,
  });

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Pickup fee preview retrieved successfully.',
    data: result,
  });
});

const updatePickupFeeStatus = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { feeStatus } = req.body;

  const result = await pickupScheduleService.updatePickupFeeStatus(id as string, feeStatus as string);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Pickup fee updated successfully.',
    data: result,
  });
});

const getPickupOptions = catchAsync(async (req, res) => {
  const { auctionId, orderId } = req.query;
  let target: string | { orderId: string; userId?: string } = String(auctionId || '');
  if (typeof orderId === 'string' && orderId) {
    const isAdmin = req.user.role === USER_ROLE.ADMIN;
    const user = isAdmin ? null : await User.findOne({ email: req.user.email }).select('_id');
    if (!isAdmin && !user) {
      throw new AppError('User not found', StatusCodes.NOT_FOUND);
    }
    target = { orderId, userId: user?._id.toString() };
  }
  const result = await pickupScheduleService.getPickupOptions(target);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Pickup options retrieved successfully.',
    data: result,
  });
});

const reschedulePickup = catchAsync(async (req, res) => {
  const result = await pickupScheduleService.reschedulePickup(
    req.params.id as string,
    req.body?.pickupDate,
    req.body?.pickupTime,
  );

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Pickup rescheduled.',
    data: result,
  });
});

const pickupScheduleController = {
  getPickupOptions,
  reschedulePickup,
  getAuctionPickupSchedule,
  requestForPickupSchedule,
  getAllPickupSchedules,
  getMyRequestForPickupProduct,
  updatePickupScheduleStatus,
  updatePickupFeeStatus,
  getPickupFeePreview,
};

export default pickupScheduleController;
