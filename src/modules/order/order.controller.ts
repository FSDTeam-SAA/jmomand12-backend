import { StatusCodes } from 'http-status-codes';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import orderService from './order.service';

const checkout = catchAsync(async (req, res) => {
  const result = await orderService.checkout(req.user.email);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Stripe checkout session created successfully',
    data: result,
  });
});

const getCheckoutPreview = catchAsync(async (req, res) => {
  const result = await orderService.getCheckoutPreview(req.user.email);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Checkout preview calculated successfully',
    data: result,
  });
});

const cancelCheckout = catchAsync(async (req, res) => {
  const sessionId = String(req.body?.session_id || '');
  if (!sessionId) {
    return sendResponse(res, {
      statusCode: StatusCodes.BAD_REQUEST,
      success: false,
      message: 'session_id is required',
      data: null,
    });
  }

  const result = await orderService.cancelCheckout(req.user.email, sessionId);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Checkout cancelled and reserved items released',
    data: result,
  });
});

const verifySession = catchAsync(async (req, res) => {
  const sessionId = String(req.query.session_id || '');
  if (!sessionId) {
    return sendResponse(res, {
      statusCode: StatusCodes.BAD_REQUEST,
      success: false,
      message: 'session_id is required',
      data: null,
    });
  }

  const result = await orderService.verifySession(req.user.email, sessionId);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Checkout session verified',
    data: result,
  });
});

const getMyOrders = catchAsync(async (req, res) => {
  const result = await orderService.getMyOrders(req.user.email);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Your orders retrieved successfully',
    data: result,
  });
});

const getAllOrders = catchAsync(async (req, res) => {
  const result = await orderService.getAllOrders();

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'All orders retrieved successfully',
    data: result,
  });
});

const orderController = {
  checkout,
  getCheckoutPreview,
  cancelCheckout,
  verifySession,
  getMyOrders,
  getAllOrders,
};

export default orderController;
