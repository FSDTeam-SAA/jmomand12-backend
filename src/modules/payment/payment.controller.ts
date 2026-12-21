import { StatusCodes } from 'http-status-codes';
import { Request, Response } from 'express';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import paymentService from './payment.service';
import orderService from '../order/order.service';
import { constructWebhookEvent } from '../../utils/stripe.utils';
import config from '../../config';
import Stripe from 'stripe';

const getAllPayments = catchAsync(async (req, res) => {
  const result = await paymentService.getAllPayments(req.query);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Payments retrieved successfully',
    data: result.data,
    meta: result.meta,
  });
});

const getTestHelperStatus = catchAsync(async (_req, res) => {
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Test payment helper status fetched successfully',
    data: paymentService.getTestHelperStatus(),
  });
});

const createSetupIntent = catchAsync(async (req, res) => {
  const { email } = req.user;
  const result = await paymentService.createSetupIntent(email);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Stripe setup intent created successfully',
    data: result,
  });
});

const getSetupIntentStatus = catchAsync(async (req, res) => {
  const { email } = req.user;
  const setupIntentId = String(req.params.setupIntentId || '');
  const result = await paymentService.getSetupIntentStatus(email, setupIntentId);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Stripe setup intent status fetched successfully',
    data: result,
  });
});

const saveDefaultPaymentMethod = catchAsync(async (req, res) => {
  const { email } = req.user;
  const result = await paymentService.saveDefaultPaymentMethod(email, req.body);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Default payment method saved successfully',
    data: result,
  });
});

const getDefaultPaymentMethodSummary = catchAsync(async (req, res) => {
  const result = await paymentService.getDefaultPaymentMethodSummary(req.user.email);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Saved payment method retrieved successfully',
    data: result,
  });
});

const createTestDefaultPaymentMethod = catchAsync(async (req, res) => {
  const { email } = req.user;
  const result = await paymentService.createTestDefaultPaymentMethod(email, req.body);

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Test default payment method saved successfully',
    data: result,
  });
});

const handleStripeWebhook = async (req: Request, res: Response) => {
  const signature = req.headers['stripe-signature'] as string;
  const body = (req as any).rawBody;

  if (!signature || !body) {
    return res.status(StatusCodes.BAD_REQUEST).json({
      success: false,
      message: 'Missing Stripe webhook signature or raw body payload',
    });
  }

  let event: Stripe.Event;

  try {
    event = constructWebhookEvent(body, signature);
  } catch (error: any) {
    return res.status(StatusCodes.BAD_REQUEST).json({
      success: false,
      message: `Webhook Error: ${error.message}`,
    });
  }

  // Handle different webhook events
  try {
    let result: any = null;

    if (event.type === 'checkout.session.completed') {
      const session = event.data.object as Stripe.Checkout.Session;
      result = await orderService.processCheckoutSessionCompleted(session);
    } else if (event.type === 'checkout.session.expired') {
      // Checkout timed out unpaid: release the units held for that order
      const session = event.data.object as Stripe.Checkout.Session;
      result = await orderService.processCheckoutSessionExpired(session);
    } else if (event.type === 'payment_intent.succeeded') {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;
      // Payment succeeded - update records
    } else if (event.type === 'payment_intent.payment_failed') {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;
      // Payment failed - could trigger notifications
    } else if (event.type === 'charge.refunded') {
      // Handle refund events
    } else if (event.type === 'customer.deleted') {
      // Handle customer deletion
    }

    return res.status(StatusCodes.OK).json({
      success: true,
      received: true,
      eventType: event.type,
      data: result,
    });
  } catch (error: any) {
    return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
      success: false,
      message: 'Error processing webhook event',
      error: error.message,
    });
  }
};

const paymentController = {
  getAllPayments,
  getTestHelperStatus,
  createSetupIntent,
  getSetupIntentStatus,
  saveDefaultPaymentMethod,
  getDefaultPaymentMethodSummary,
  createTestDefaultPaymentMethod,
  handleStripeWebhook,
};

export default paymentController;
