import Stripe from 'stripe';
import { StatusCodes } from 'http-status-codes';
import config from '../../config';
import AppError from '../../errors/AppError';
import { User } from '../user/user.model';
import PaymentRetry from './payment-retry.model';
import AuctionProduct from '../AuctionProduct/AuctionProduct.model';
import { Types } from 'mongoose';
import Invoice from '../invoice/invoice.model';
import Order from '../order/order.model';

type AdminPaymentRow = {
  date: Date | null;
  transactionId: string | null;
  method: string;
  amount: number;
};

import { getStripe } from '../../utils/stripe.utils';

const isStripeTestMode = () => config.stripe.isTest || config.stripe.secretKey?.startsWith('sk_test_') === true;

const getTestHelperStatus = () => ({
  enabled: config.NODE_ENV !== 'production' && isStripeTestMode(),
  mode: config.stripe.mode,
});

const requireStripe = () => getStripe();

const handleStripeError = (error: any): never => {
  if (error?.type === 'StripeAuthenticationError') {
    throw new AppError(
      'Stripe rejected the configured secret key. Add a valid test/live secret key in .env and restart the server.',
      StatusCodes.BAD_GATEWAY,
    );
  }

  if (error?.type === 'StripeInvalidRequestError') {
    throw new AppError(error.message || 'Invalid Stripe request', StatusCodes.BAD_REQUEST);
  }

  if (error?.type === 'StripeCardError') {
    throw new AppError(error.message || 'Card was declined', StatusCodes.PAYMENT_REQUIRED);
  }

  throw error;
};

const toAppStripeError = (error: any): never => handleStripeError(error);

const getOrCreateStripeCustomer = async (email: string): Promise<string> => {
  const user = await User.findOne({ email });
  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  const stripeClient = requireStripe();

  if (user.stripeCustomerId) {
    try {
      const existingCustomer = await stripeClient.customers.retrieve(user.stripeCustomerId);
      if (!existingCustomer.deleted) {
        return user.stripeCustomerId;
      }
    } catch (error: any) {
      const isMissingCustomer =
        error?.code === 'resource_missing' ||
        error?.raw?.code === 'resource_missing' ||
        (typeof error?.message === 'string' && error.message.toLowerCase().includes('no such customer'));

      if (!isMissingCustomer) {
        return toAppStripeError(error);
      }
    }

    // Customer does not exist in the active Stripe account/mode (switched test/live mode)
    // Clear stale customer ID and default payment method so a fresh one is created
    await User.updateOne(
      { _id: user._id },
      {
        $unset: { stripeCustomerId: 1, defaultPaymentMethodId: 1 },
        $set: { hasDefaultPaymentMethod: false },
      },
    );
  }

  try {
    const customer = await stripeClient.customers.create({
      email: user.email,
      name: `${user.firstName} ${user.lastName}`,
      phone: user.phone,
      metadata: {
        userId: user._id.toString(),
      },
    });

    await User.updateOne(
      { _id: user._id },
      {
        $set: { stripeCustomerId: customer.id },
      },
    );

    return customer.id;
  } catch (error) {
    return toAppStripeError(error);
  }
};

const createSetupIntent = async (email: string): Promise<{
  customerId: string;
  setupIntentId: string;
  clientSecret: string | null;
  publishableKey?: string;
  testHelperEnabled?: boolean;
}> => {
  const stripeClient = requireStripe();
  const customerId = await getOrCreateStripeCustomer(email);

  try {
    const setupIntent = await stripeClient.setupIntents.create({
      customer: customerId,
      payment_method_types: ['card'],
      usage: 'off_session',
    });

    const response: {
      customerId: string;
      setupIntentId: string;
      clientSecret: string | null;
      publishableKey?: string;
      testHelperEnabled?: boolean;
    } = {
      customerId,
      setupIntentId: setupIntent.id,
      clientSecret: setupIntent.client_secret,
      testHelperEnabled: config.NODE_ENV !== 'production' && isStripeTestMode(),
    };

    if (config.stripe.publishableKey) {
      response.publishableKey = config.stripe.publishableKey;
    }

    return response;
  } catch (error) {
    return toAppStripeError(error);
  }
};

const getSetupIntentStatus = async (email: string, setupIntentId: string) => {
  const stripeClient = requireStripe();
  const customerId = await getOrCreateStripeCustomer(email);

  if (!setupIntentId?.trim()) {
    throw new AppError('setupIntentId is required', StatusCodes.BAD_REQUEST);
  }

  try {
    const setupIntent = await stripeClient.setupIntents.retrieve(setupIntentId.trim());
    if (setupIntent.customer !== customerId) {
      throw new AppError('SetupIntent does not belong to this customer', StatusCodes.FORBIDDEN);
    }

    return {
      id: setupIntent.id,
      status: setupIntent.status,
      customer: setupIntent.customer,
      paymentMethodId:
        typeof setupIntent.payment_method === 'string' ? setupIntent.payment_method : undefined,
      canSaveAsDefault: setupIntent.status === 'succeeded',
      nextStep:
        setupIntent.status === 'succeeded'
          ? 'Send this setupIntentId to /api/v1/payments/default-payment-method.'
          : 'Confirm the clientSecret with Stripe.js/Elements before saving this card.',
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    return toAppStripeError(error);
  }
};

const saveDefaultPaymentMethod = async (
  email: string,
  payload: {
    setupIntentId?: string;
    paymentMethodId?: string;
  },
) => {
  const stripeClient = requireStripe();
  const customerId = await getOrCreateStripeCustomer(email);

  const setupIntentId = payload.setupIntentId?.trim();
  let paymentMethodId = payload.paymentMethodId?.trim();

  if (!setupIntentId && !paymentMethodId) {
    throw new AppError(
      'setupIntentId is required after confirming the card with Stripe Elements.',
      StatusCodes.BAD_REQUEST,
    );
  }

  try {
    if (setupIntentId) {
      const setupIntent = await stripeClient.setupIntents.retrieve(setupIntentId);
      if (setupIntent.customer !== customerId) {
        throw new AppError('SetupIntent does not belong to this customer', StatusCodes.FORBIDDEN);
      }

      if (setupIntent.status !== 'succeeded') {
        throw new AppError(
          `Card setup is not completed yet. Current SetupIntent status is "${setupIntent.status}". Confirm the clientSecret with Stripe.js/Elements first, then retry this endpoint.`,
          StatusCodes.BAD_REQUEST,
        );
      }

      if (typeof setupIntent.payment_method !== 'string') {
        throw new AppError('SetupIntent does not have a saved payment method', StatusCodes.BAD_REQUEST);
      }

      paymentMethodId = setupIntent.payment_method;
    }

    if (!paymentMethodId) {
      throw new AppError('A valid payment method is required', StatusCodes.BAD_REQUEST);
    }

    const confirmedPaymentMethodId = paymentMethodId;
    const paymentMethod = await stripeClient.paymentMethods.retrieve(confirmedPaymentMethodId);
    if (paymentMethod.customer && paymentMethod.customer !== customerId) {
      throw new AppError('Payment method belongs to another Stripe customer', StatusCodes.FORBIDDEN);
    }

    if (!paymentMethod.customer) {
      await stripeClient.paymentMethods.attach(confirmedPaymentMethodId, {
        customer: customerId,
      });
    }

    await stripeClient.customers.update(customerId, {
      invoice_settings: {
        default_payment_method: confirmedPaymentMethodId,
      },
    });

    paymentMethodId = confirmedPaymentMethodId;
  } catch (error) {
    if (error instanceof AppError) throw error;
    return toAppStripeError(error);
  }

  const user = await User.findOneAndUpdate(
    { email },
    {
      stripeCustomerId: customerId,
      defaultPaymentMethodId: paymentMethodId,
      hasDefaultPaymentMethod: true,
    },
    { new: true },
  ).select('-password -otp -otpExpires -resetPasswordOtp -resetPasswordOtpExpires');

  return user;
};

const getDefaultPaymentMethodSummary = async (email: string) => {
  const user = await User.findOne({ email }).select('stripeCustomerId defaultPaymentMethodId hasDefaultPaymentMethod');

  if (!user?.hasDefaultPaymentMethod || !user.stripeCustomerId || !user.defaultPaymentMethodId) {
    throw new AppError('No saved payment method was found for this account.', StatusCodes.NOT_FOUND);
  }

  try {
    const paymentMethod = await requireStripe().paymentMethods.retrieve(user.defaultPaymentMethodId);

    if (paymentMethod.customer !== user.stripeCustomerId || paymentMethod.type !== 'card' || !paymentMethod.card) {
      throw new AppError('The saved payment method is no longer available.', StatusCodes.BAD_REQUEST);
    }

    return {
      brand: paymentMethod.card.brand,
      last4: paymentMethod.card.last4,
      expMonth: paymentMethod.card.exp_month,
      expYear: paymentMethod.card.exp_year,
    };
  } catch (error: any) {
    if (error instanceof AppError) throw error;

    const isMissing =
      error?.code === 'resource_missing' ||
      error?.raw?.code === 'resource_missing' ||
      (typeof error?.message === 'string' &&
        (error.message.toLowerCase().includes('no such payment_method') ||
          error.message.toLowerCase().includes('no such customer')));

    if (isMissing) {
      const updateFields: any = {
        $set: { hasDefaultPaymentMethod: false },
        $unset: { defaultPaymentMethodId: 1 },
      };
      if (typeof error?.message === 'string' && error.message.toLowerCase().includes('no such customer')) {
        updateFields.$unset.stripeCustomerId = 1;
      }
      await User.updateOne({ _id: user._id }, updateFields);
      throw new AppError('No saved payment method was found for this account.', StatusCodes.NOT_FOUND);
    }

    return toAppStripeError(error);
  }
};

const createTestDefaultPaymentMethod = async (
  email: string,
  payload: {
    testPaymentMethodId?: string;
  },
) => {
  if (config.NODE_ENV === 'production' || !isStripeTestMode()) {
    throw new AppError(
      'Test card helper is available only outside production with a Stripe test secret key.',
      StatusCodes.FORBIDDEN,
    );
  }

  const stripeClient = requireStripe();
  const customerId = await getOrCreateStripeCustomer(email);
  const testPaymentMethodId = payload.testPaymentMethodId?.trim() || 'pm_card_visa';

  if (!testPaymentMethodId.startsWith('pm_card_')) {
    throw new AppError(
      'Only Stripe test payment method IDs like pm_card_visa are allowed here.',
      StatusCodes.BAD_REQUEST,
    );
  }

  try {
    const setupIntent = await stripeClient.setupIntents.create({
      customer: customerId,
      payment_method: testPaymentMethodId,
      payment_method_types: ['card'],
      usage: 'off_session',
      confirm: true,
    });

    return saveDefaultPaymentMethod(email, {
      setupIntentId: setupIntent.id,
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    return toAppStripeError(error);
  }
};

const chargeSavedPaymentMethod = async (params: {
  customerId: string;
  paymentMethodId: string;
  amount: number;
  description: string;
  metadata: Record<string, string>;
  // Stripe returns the original payment instead of charging again for a repeated key.
  idempotencyKey: string;
}): Promise<Stripe.PaymentIntent> => {
  const stripeClient = requireStripe();

  try {
    return await stripeClient.paymentIntents.create(
      {
        amount: Math.round(params.amount * 100),
        currency: 'usd',
        customer: params.customerId,
        payment_method: params.paymentMethodId,
        off_session: true,
        confirm: true,
        description: params.description,
        metadata: params.metadata,
      },
      { idempotencyKey: params.idempotencyKey },
    );
  } catch (error) {
    return toAppStripeError(error);
  }
};

/**
 * Create a payment retry record when initial payment fails
 * Used by auction cron when winner payment fails
 */
const createPaymentRetry = async (params: {
  auctionProductId: string;
  auctionId: string;
  winnerId: string;
  amount: number;
  failureReason: string;
  productTitle: string;
}): Promise<any> => {
  const retryRecord = await PaymentRetry.create({
    auctionProductId: new Types.ObjectId(params.auctionProductId),
    auctionId: new Types.ObjectId(params.auctionId),
    winnerId: new Types.ObjectId(params.winnerId),
    amount: params.amount,
    status: 'pending',
    retryCount: 0,
    maxRetries: 3,
    failureReason: params.failureReason,
    productTitle: params.productTitle,
    nextRetryAt: new Date(Date.now() + 60 * 60 * 1000), // Retry after 1 hour
  });

  return retryRecord;
};

/**
 * Process a single payment retry
 * Returns success or updates retry count and schedules next retry
 */
const processPaymentRetry = async (retryId: string): Promise<{
  success: boolean;
  message: string;
  paymentIntentId?: string;
}> => {
  const retry = await PaymentRetry.findById(retryId);
  if (!retry) {
    throw new AppError('Payment retry record not found', StatusCodes.NOT_FOUND);
  }

  if (retry.status !== 'pending') {
    throw new AppError(`Cannot process retry with status: ${retry.status}`, StatusCodes.BAD_REQUEST);
  }

  const auctionProduct = await AuctionProduct.findById(retry.auctionProductId);
  // Only a lot that is still waiting for its payment may be charged.
  if (!auctionProduct || auctionProduct.status !== 'payment_failed') {
    const reason = `Auction product is "${auctionProduct?.status ?? 'missing'}"`;
    retry.status = 'failed';
    retry.failureReason = reason;
    await retry.save();
    throw new AppError(`Cannot retry payment: ${reason}`, StatusCodes.BAD_REQUEST);
  }

  const winner = await User.findById(retry.winnerId);
  if (!winner || !winner.defaultPaymentMethodId || !winner.stripeCustomerId) {
    throw new AppError('Winner or payment method not found', StatusCodes.NOT_FOUND);
  }

  try {
    const paymentIntent = await chargeSavedPaymentMethod({
      customerId: winner.stripeCustomerId,
      paymentMethodId: winner.defaultPaymentMethodId,
      amount: retry.amount,
      description: `Auction payment retry for ${retry.productTitle}`,
      metadata: {
        auctionProductId: retry.auctionProductId.toString(),
        auctionId: retry.auctionId.toString(),
        winnerId: retry.winnerId.toString(),
        retryAttempt: (retry.retryCount + 1).toString(),
      },
      idempotencyKey: `auction-lot-${retry.auctionProductId}-retry-${retry.retryCount + 1}`,
    });

    // Mark retry as successful
    retry.status = 'success';
    retry.lastAttemptAt = new Date();
    retry.stripePaymentIntentId = paymentIntent.id;
    await retry.save();

    return {
      success: true,
      message: 'Payment retry successful',
      paymentIntentId: paymentIntent.id,
    };
  } catch (error: any) {
    const failureMessage = error instanceof AppError ? error.message : error?.message || 'Unknown error';

    retry.lastAttemptAt = new Date();
    retry.retryCount += 1;
    retry.failureReason = failureMessage;

    if (retry.retryCount >= retry.maxRetries) {
      retry.status = 'failed';
    } else {
      // Schedule next retry: exponential backoff
      // 1st retry: 1 hour, 2nd retry: 2 hours, 3rd retry: 4 hours
      const delayMs = Math.pow(2, retry.retryCount) * 60 * 60 * 1000;
      retry.nextRetryAt = new Date(Date.now() + delayMs);
    }

    await retry.save();

    return {
      success: false,
      message: `Payment retry failed. Attempt ${retry.retryCount}/${retry.maxRetries}. Next retry at: ${retry.nextRetryAt?.toISOString() || 'N/A'}`,
    };
  }
};

/**
 * Get all pending payment retries due for processing
 */
const getPendingPaymentRetries = async (): Promise<any[]> => {
  const now = new Date();
  const retries = await PaymentRetry.find({
    status: 'pending',
    nextRetryAt: { $lte: now },
  }).sort({ nextRetryAt: 1 });

  return retries;
};

/**
 * Cleanup: Mark stale failed retries and update AuctionProduct status
 */
const finalizeFailedPaymentRetries = async (): Promise<number> => {
  const now = new Date();
  const failedRetries = await PaymentRetry.find({
    status: 'failed',
    updatedAt: { $lt: new Date(now.getTime() - 24 * 60 * 60 * 1000) }, // Older than 24 hours
  });

  let count = 0;
  for (const retry of failedRetries) {
    // Update AuctionProduct to final failure state
    await AuctionProduct.findByIdAndUpdate(
      retry.auctionProductId,
      {
        status: 'payment_failed',
        paymentStatus: 'failed',
      },
      { new: true },
    );
    count++;
  }

  return count;
};

/**
 * Handle successful payment retry - called by processPaymentRetry on success
 */
const markPaymentRetrySuccessful = async (retryId: string, paymentIntentId: string): Promise<any> => {
  const retry = await PaymentRetry.findByIdAndUpdate(
    retryId,
    {
      status: 'success',
      stripePaymentIntentId: paymentIntentId,
      lastAttemptAt: new Date(),
    },
    { new: true },
  );

  if (retry) {
    // Update AuctionProduct to reflect payment success
    await AuctionProduct.findByIdAndUpdate(
      retry.auctionProductId,
      {
        status: 'sold',
        paymentStatus: 'paid',
        lastPaymentRetryAt: new Date(),
      },
    );
  }

  return retry;
};

const normalizePositiveInteger = (value: unknown, fallback: number, max?: number) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;

  const integer = Math.floor(parsed);
  return max ? Math.min(integer, max) : integer;
};

const getPaymentDate = (payment: any): Date | null =>
  payment.paidAt ?? payment.updatedAt ?? payment.createdAt ?? null;

const getPaymentMethod = (transactionId?: string) => {
  if (transactionId?.startsWith('pi_')) return 'card';

  return 'card';
};

const getAllPayments = async (query: Record<string, unknown>) => {
  const page = normalizePositiveInteger(query.page, 1);
  const limit = normalizePositiveInteger(query.limit, 10, 100);
  const skip = (page - 1) * limit;

  const [invoices, orders] = await Promise.all([
    Invoice.find({ status: 'paid' })
      .select('paidAt updatedAt createdAt stripePaymentIntentId amount')
      .lean(),
    Order.find({ status: 'paid' })
      .select('paidAt updatedAt createdAt stripePaymentIntentId totalAmount')
      .lean(),
  ]);

  const payments: AdminPaymentRow[] = [
    ...invoices.map((invoice: any) => ({
      date: getPaymentDate(invoice),
      transactionId: invoice.stripePaymentIntentId ?? null,
      method: getPaymentMethod(invoice.stripePaymentIntentId),
      amount: Number(invoice.amount ?? 0),
    })),
    ...orders.map((order: any) => ({
      date: getPaymentDate(order),
      transactionId: order.stripePaymentIntentId ?? null,
      method: getPaymentMethod(order.stripePaymentIntentId),
      amount: Number(order.totalAmount ?? 0),
    })),
  ].sort((a, b) => {
    const firstDate = a.date ? new Date(a.date).getTime() : 0;
    const secondDate = b.date ? new Date(b.date).getTime() : 0;

    return secondDate - firstDate;
  });

  const total = payments.length;

  return {
    meta: {
      page,
      limit,
      total,
      totalPage: Math.ceil(total / limit),
    },
    data: payments.slice(skip, skip + limit),
  };
};

const paymentService = {
  getAllPayments,
  getTestHelperStatus,
  createSetupIntent,
  getSetupIntentStatus,
  saveDefaultPaymentMethod,
  getDefaultPaymentMethodSummary,
  createTestDefaultPaymentMethod,
  chargeSavedPaymentMethod,
  createPaymentRetry,
  processPaymentRetry,
  getPendingPaymentRetries,
  finalizeFailedPaymentRetries,
  markPaymentRetrySuccessful,
};

export default paymentService;
