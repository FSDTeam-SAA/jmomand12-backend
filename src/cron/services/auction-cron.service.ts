import { HydratedDocument, Types } from 'mongoose';
import AppError from '../../errors/AppError';
import logger from '../../logger';
import Auction from '../../modules/auction/auction.model';
import { IAuctionProduct } from '../../modules/AuctionProduct/AuctionProduct.interface';
import AuctionProduct from '../../modules/AuctionProduct/AuctionProduct.model';
import invoiceService from '../../modules/invoice/invoice.service';
import paymentService from '../../modules/payment/payment.service';
import Product from '../../modules/product/product.model';
import { User } from '../../modules/user/user.model';
import { getOrCreateSystemUser } from '../../modules/user/user.utils';
import Settings from '../../modules/settings/settings.model';
import Bid from '../../modules/bid/bid.model';
import { calculateAuctionInvoiceCharges } from '../../modules/invoice/invoice.utils';
import {
  createNotification,
  emitAuctionStatusUpdate,
  emitAuctionBidUpdate,
} from '../../socket/notification.service';

export interface IAuctionActivationResult {
  activatedCount: number;
  executionTimeMs: number;
  logs: string[];
}

export interface IAuctionProductProcessingResult {
  auctionProductId: string;
  status: string;
  paymentStatus?: string;
  message: string;
}

export interface IAuctionProcessingResult {
  auctionId: string;
  success: boolean;
  message: string;
  processedProducts: number;
  productResults: IAuctionProductProcessingResult[];
  errors?: string[];
  // Another request or the scheduler closed this auction first; nothing was done here.
  alreadyClosed?: boolean;
}

export interface IAuctionCloseResult {
  closed: number;
  executionTimeMs: number;
  results: IAuctionProcessingResult[];
}

const buildErrorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Unknown error';
};

const activateDueAuctions = async (): Promise<IAuctionActivationResult> => {
  const startTime = Date.now();
  const now = new Date();

  logger.info({ now }, 'Auction activation service started');

  const auctions = await Auction.find({
    status: 'upcoming',
    startsAt: { $lte: now },
    endsAt: { $gt: now },
  }).select('_id products');

  if (auctions.length === 0) {
    const executionTimeMs = Date.now() - startTime;
    const message = 'No auctions ready for activation';
    logger.info({ executionTimeMs }, message);
    return {
      activatedCount: 0,
      executionTimeMs,
      logs: [message],
    };
  }

  const auctionIds = auctions.map((auction) => auction._id);
  const auctionUpdate = await Auction.updateMany(
    { _id: { $in: auctionIds } },
    { status: 'active' },
  );

  const auctionProductUpdate = await AuctionProduct.updateMany(
    { auctionId: { $in: auctionIds }, status: { $ne: 'cancelled' } },
    { status: 'active' },
  );

  const productIds = auctions.flatMap((auction) => auction.products);
  const productUpdate = await Product.updateMany(
    { _id: { $in: productIds } },
    { inventoryStatus: 'auction_active' },
  );

  const executionTimeMs = Date.now() - startTime;
  const message = `Activated ${auctionUpdate.modifiedCount} auction(s), updated ${auctionProductUpdate.modifiedCount} auction product(s), and reserved ${productUpdate.modifiedCount} product(s)`;

  logger.info(
    {
      activatedCount: auctionUpdate.modifiedCount,
      auctionProductsUpdated: auctionProductUpdate.modifiedCount,
      productsUpdated: productUpdate.modifiedCount,
      executionTimeMs,
    },
    message,
  );

  auctions.forEach((auction) => {
    emitAuctionStatusUpdate(auction._id.toString(), {
      auctionId: auction._id.toString(),
      status: 'active',
    });
  });

  return {
    activatedCount: auctionUpdate.modifiedCount,
    executionTimeMs,
    logs: [message],
  };
};

const closeDueAuctions = async (): Promise<IAuctionCloseResult> => {
  const startTime = Date.now();
  const now = new Date();

  logger.info({ now }, 'Auction closing service started');

  const auctions = await Auction.find({
    status: 'active',
    endsAt: { $lte: now },
  });

  const results: IAuctionProcessingResult[] = [];

  for (const auction of auctions) {
    try {
      const auctionResult = await processAuction(auction);
      results.push(auctionResult);
    } catch (error: unknown) {
      const message = buildErrorMessage(error);
      logger.error(
        {
          auctionId: auction._id.toString(),
          error: message,
        },
        'Failed to process auction during closeDueAuctions',
      );
      results.push({
        auctionId: auction._id.toString(),
        success: false,
        message,
        processedProducts: 0,
        productResults: [],
        errors: [message],
      });
    }
  }

  const executionTimeMs = Date.now() - startTime;
  logger.info(
    {
      closed: results.length,
      executionTimeMs,
    },
    'Auction closing service completed',
  );

  return {
    closed: results.length,
    executionTimeMs,
    results,
  };
};

const processAuction = async (auction: {
  _id: Types.ObjectId;
  auctionId?: string;
}): Promise<IAuctionProcessingResult> => {
  const auctionId = auction._id.toString();
  const productResults: IAuctionProductProcessingResult[] = [];

  logger.info({ auctionId }, 'Processing auction close event');

  // Only the caller that flips the auction from active to ended may charge winners. Without
  // this, a double click on Close (or Close at the same moment as the scheduler) charged
  // every winner more than once.
  const claimed = await Auction.findOneAndUpdate(
    { _id: auction._id, status: 'active' },
    { status: 'ended' },
  );
  if (!claimed) {
    return {
      auctionId,
      success: true,
      message: `Auction ${auctionId} is already closed`,
      processedProducts: 0,
      productResults: [],
      alreadyClosed: true,
    };
  }

  // Withdrawn (cancelled) lots are skipped: nobody should be charged for them.
  const auctionProducts = await AuctionProduct.find({
    auctionId: auction._id,
    status: { $ne: 'cancelled' },
  });

  emitAuctionStatusUpdate(auctionId, {
    auctionId,
    status: 'ended',
  });

  for (const auctionProduct of auctionProducts) {
    try {
      const result = await processAuctionProduct(auctionProduct);
      productResults.push(result);
    } catch (error: unknown) {
      const message = buildErrorMessage(error);
      logger.error(
        {
          auctionId,
          auctionProductId: auctionProduct._id.toString(),
          error: message,
        },
        'Failed to process auction product',
      );
      productResults.push({
        auctionProductId: auctionProduct._id.toString(),
        status: auctionProduct.status,
        message,
      });
    }
  }

  const success = productResults.every((result) => result.status !== 'payment_failed');
  const message = `Auction processing completed for ${auctionId}`;

  return {
    auctionId,
    success,
    message,
    processedProducts: auctionProducts.length,
    productResults,
  };
};

const processAuctionProduct = async (
  auctionProduct: HydratedDocument<IAuctionProduct>,
): Promise<IAuctionProductProcessingResult> => {
  auctionProduct.closedAt = new Date();

  // Resolve effective reserve price from auction lot or underlying product
  const baseProduct = await Product.findById(auctionProduct.productId).select('reservePrice inventoryStatus');
  const effectiveReservePrice =
    auctionProduct.reservePrice != null && auctionProduct.reservePrice > 0
      ? auctionProduct.reservePrice
      : baseProduct?.reservePrice != null && baseProduct.reservePrice > 0
        ? baseProduct.reservePrice
        : 0;

  if (!auctionProduct.highestBid?.amount || auctionProduct.highestBid.amount <= 0) {
    return await markUnsold(auctionProduct, 'No bids received');
  }

  if (auctionProduct.highestBid?.bidder) {
    const highestBidUser = await User.findById(auctionProduct.highestBid.bidder);
    if (highestBidUser?.isSystemUser) {
      return await markUnsold(auctionProduct, 'Reserve price not met - System highest bidder');
    }
  }

  if (effectiveReservePrice > 0 && auctionProduct.highestBid.amount < effectiveReservePrice) {
    return await markUnsold(auctionProduct, 'Reserve price not met');
  }

  await assignWinner(auctionProduct);

  const paymentResult = await processPayment(auctionProduct);
  return paymentResult;
};

const markUnsold = async (
  auctionProduct: HydratedDocument<IAuctionProduct>,
  reason: string,
): Promise<IAuctionProductProcessingResult> => {
  auctionProduct.status = 'unsold';
  auctionProduct.winner = undefined;
  auctionProduct.soldPrice = undefined;
  auctionProduct.paymentStatus = 'failed';
  auctionProduct.pickupStatus = 'pending';
  await auctionProduct.save();

  await Product.findByIdAndUpdate(auctionProduct.productId, {
    inventoryStatus: 'unsold',
  });

  await notifyAuctionProductBidders(auctionProduct, {
    type: 'auction_lost',
    message: 'Auction ended without a sale.',
  });

  logger.info(
    {
      auctionProductId: auctionProduct._id.toString(),
      reason,
    },
    'Auction product marked unsold',
  );

  return {
    auctionProductId: auctionProduct._id.toString(),
    status: auctionProduct.status,
    paymentStatus: auctionProduct.paymentStatus,
    message: reason,
  };
};

const notifyAuctionProductBidders = async (
  auctionProduct: HydratedDocument<IAuctionProduct>,
  params: {
    type: string;
    message: string;
    excludeUserId?: string;
  },
) => {
  const bidderIds = await Bid.distinct('bidderId', {
    auctionProductId: auctionProduct._id,
  });

  const recipients = bidderIds.filter(
    (bidderId) => bidderId && bidderId.toString() !== params.excludeUserId,
  );

  await Promise.all(
    recipients.map((bidderId) =>
      createNotification({
        to: bidderId,
        id: auctionProduct._id as Types.ObjectId,
        type: params.type,
        message: params.message,
      }),
    ),
  );
};

const notifyWinnerAndBidders = async (params: {
  auctionProduct: HydratedDocument<IAuctionProduct>;
  winnerId: string;
  productTitle: string;
  invoiceId: Types.ObjectId;
  amount: number;
}) => {
  await Promise.all([
    createNotification({
      to: new Types.ObjectId(params.winnerId),
      id: params.auctionProduct._id as Types.ObjectId,
      type: 'auction_won',
      message: `You won ${params.productTitle}. Payment was collected successfully.`,
    }),
    createNotification({
      to: new Types.ObjectId(params.winnerId),
      id: params.invoiceId,
      type: 'payment_success',
      message: `Payment successful for ${params.productTitle}: $${params.amount.toFixed(2)}.`,
    }),
    notifyAuctionProductBidders(params.auctionProduct, {
      type: 'auction_lost',
      message: `Auction ended for ${params.productTitle}. Another bidder won.`,
      excludeUserId: params.winnerId,
    }),
  ]);
};

// A retried payment went through: bring the lot, item and invoice to the same state as a
// payment that succeeded the first time.
const completeRetriedPayment = async (
  retry: {
    auctionProductId: Types.ObjectId;
    auctionId: Types.ObjectId;
    winnerId: Types.ObjectId;
    amount: number;
    productTitle?: string;
  },
  paymentIntentId: string,
) => {
  const auctionProduct = await AuctionProduct.findById(retry.auctionProductId);
  if (!auctionProduct) return;

  auctionProduct.status = 'sold';
  auctionProduct.paymentStatus = 'paid';
  auctionProduct.soldPrice = auctionProduct.highestBid.amount;
  auctionProduct.lastPaymentRetryAt = new Date();
  await auctionProduct.save();

  await Product.findByIdAndUpdate(auctionProduct.productId, {
    inventoryStatus: 'ready_for_pickup',
  });

  const productTitle = retry.productTitle || 'your item';
  const invoice = await invoiceService.markFailedInvoicePaid({
    auctionId: retry.auctionId.toString(),
    productId: auctionProduct.productId.toString(),
    customerId: retry.winnerId.toString(),
    stripePaymentIntentId: paymentIntentId,
    productTitle,
  });
  if (!invoice) {
    logger.error(
      { auctionProductId: auctionProduct._id.toString(), paymentIntentId },
      'Payment retry succeeded but no failed invoice was found to mark as paid',
    );
    return;
  }

  await notifyWinnerAndBidders({
    auctionProduct,
    winnerId: retry.winnerId.toString(),
    productTitle,
    invoiceId: invoice._id as Types.ObjectId,
    amount: retry.amount,
  });
};

const assignWinner = async (auctionProduct: HydratedDocument<IAuctionProduct>): Promise<void> => {
  if (!auctionProduct.highestBid?.bidder) {
    throw new AppError('Cannot assign winner because highest bidder is missing', 500);
  }

  const baseProduct = await Product.findById(auctionProduct.productId).select('reservePrice');
  const effectiveReservePrice =
    auctionProduct.reservePrice != null && auctionProduct.reservePrice > 0
      ? auctionProduct.reservePrice
      : baseProduct?.reservePrice != null && baseProduct.reservePrice > 0
        ? baseProduct.reservePrice
        : 0;

  if (
    effectiveReservePrice > 0 &&
    (!auctionProduct.highestBid?.amount || auctionProduct.highestBid.amount < effectiveReservePrice)
  ) {
    throw new AppError('Cannot assign winner: Reserve price not met', 400);
  }

  auctionProduct.winner = auctionProduct.highestBid.bidder;
  auctionProduct.status = 'payment_pending';
  auctionProduct.paymentStatus = 'pending';
  await auctionProduct.save();

  logger.info(
    {
      auctionProductId: auctionProduct._id.toString(),
      winnerId: auctionProduct.winner.toString(),
    },
    'Winner assigned to auction product',
  );
};

const processPayment = async (
  auctionProduct: HydratedDocument<IAuctionProduct>,
): Promise<IAuctionProductProcessingResult> => {
  if (auctionProduct.status === 'unsold') {
    throw new AppError('Cannot process payment for an unsold auction product', 400);
  }

  if (!auctionProduct.winner) {
    throw new AppError('Auction product winner is not assigned', 500);
  }

  const winner = await User.findById(auctionProduct.winner);
  if (!winner) {
    throw new AppError('Winner user not found', 404);
  }

  if (
    !winner.hasDefaultPaymentMethod ||
    !winner.defaultPaymentMethodId ||
    !winner.stripeCustomerId
  ) {
    throw new AppError('Winner does not have a saved payment method', 400);
  }

  const product = await Product.findById(auctionProduct.productId);
  if (!product) {
    throw new AppError('Auction product base product not found', 404);
  }

  const effectiveReservePrice =
    auctionProduct.reservePrice != null && auctionProduct.reservePrice > 0
      ? auctionProduct.reservePrice
      : product.reservePrice != null && product.reservePrice > 0
        ? product.reservePrice
        : 0;

  if (
    effectiveReservePrice > 0 &&
    (!auctionProduct.highestBid?.amount || auctionProduct.highestBid.amount < effectiveReservePrice)
  ) {
    throw new AppError('Cannot process payment: Reserve price not met', 400);
  }

  const [auction, settings] = await Promise.all([
    Auction.findById(auctionProduct.auctionId).select(
      'title buyerPremiumEnabled buyerPremiumAmount buyerPremiumRate',
    ),
    Settings.findOneAndUpdate(
      { key: 'platform' },
      { $setOnInsert: { key: 'platform' } },
      { new: true, upsert: true },
    ),
  ]);

  const charges = calculateAuctionInvoiceCharges({
    winningBid: auctionProduct.highestBid.amount,
    // Newly published auctions carry their own locked-in rate (can be 0%). Older auctions
    // have no rate and keep the original behaviour.
    buyerPremiumRate: auction?.buyerPremiumRate,
    buyerPremiumAmount: auction?.buyerPremiumAmount,
    settings,
  });

  let paymentIntent: Awaited<ReturnType<typeof paymentService.chargeSavedPaymentMethod>>;
  try {
    paymentIntent = await paymentService.chargeSavedPaymentMethod({
      customerId: winner.stripeCustomerId,
      paymentMethodId: winner.defaultPaymentMethodId,
      amount: charges.totalAmount,
      description: `Auction payment for ${product.title}`,
      metadata: {
        auctionProductId: auctionProduct._id.toString(),
        auctionId: auctionProduct.auctionId.toString(),
        productId: product._id.toString(),
        winnerId: winner._id.toString(),
        subtotal: charges.subtotal.toString(),
        buyerPremiumAmount: charges.buyerPremiumAmount.toString(),
        salesTaxAmount: charges.salesTaxAmount.toString(),
        creditCardFeeAmount: charges.creditCardFeeAmount.toString(),
        totalAmount: charges.totalAmount.toString(),
      },
      idempotencyKey: `auction-lot-${auctionProduct._id}-initial`,
    });
  } catch (error: unknown) {
    const failureReason = buildErrorMessage(error);

    auctionProduct.status = 'payment_failed';
    auctionProduct.paymentStatus = 'failed';
    auctionProduct.paymentRetryCount = 0;
    auctionProduct.lastPaymentRetryAt = new Date();
    await auctionProduct.save();

    await Product.findByIdAndUpdate(product._id, {
      inventoryStatus: 'payment_pending',
    });

    // Create a payment retry record for later processing
    try {
      await paymentService.createPaymentRetry({
        auctionProductId: auctionProduct._id.toString(),
        auctionId: auctionProduct.auctionId.toString(),
        winnerId: winner._id.toString(),
        amount: charges.totalAmount,
        failureReason,
        productTitle: product.title,
      });

      logger.info(
        {
          auctionProductId: auctionProduct._id.toString(),
          winnerId: winner._id.toString(),
          reason: failureReason,
        },
        'Auction product payment failed - retry scheduled',
      );
    } catch (retryError) {
      logger.error(
        {
          auctionProductId: auctionProduct._id.toString(),
          error: buildErrorMessage(retryError),
        },
        'Failed to create payment retry record',
      );
    }

    await invoiceService.createFailedPaymentInvoice({
      auctionId: auctionProduct.auctionId.toString(),
      productId: product._id.toString(),
      customerId: winner._id.toString(),
      inventoryId: product.inventoryId,
      amount: charges.totalAmount,
      charges,
      failureReason,
    });

    await Product.findByIdAndUpdate(product._id, {
      inventoryStatus: 'payment_pending',
    });

    await createNotification({
      to: new Types.ObjectId(winner._id.toString()),
      id: auctionProduct._id as Types.ObjectId,
      type: 'payment_failed',
      message: `Payment failed for ${product.title}. We will retry your saved payment method.`,
    });

    logger.error(
      {
        auctionProductId: auctionProduct._id.toString(),
        winnerId: winner._id.toString(),
        reason: failureReason,
      },
      'Auction product payment failed',
    );

    return {
      auctionProductId: auctionProduct._id.toString(),
      status: auctionProduct.status,
      paymentStatus: auctionProduct.paymentStatus,
      message: `Payment failed: ${failureReason}. Retry scheduled.`,
    };
  }

  // The customer has been charged. Nothing below may fall back to the "payment failed"
  // path, because that would queue a retry and charge them a second time.
  auctionProduct.status = 'sold';
  auctionProduct.paymentStatus = 'paid';
  auctionProduct.soldPrice = auctionProduct.highestBid.amount;
  auctionProduct.pickupStatus = 'pending';
  await auctionProduct.save();

  await Product.findByIdAndUpdate(product._id, {
    inventoryStatus: 'ready_for_pickup',
  });

  try {
    const invoice = await invoiceService.createPaidInvoice({
      auctionId: auctionProduct.auctionId.toString(),
      productId: product._id.toString(),
      customerId: winner._id.toString(),
      inventoryId: product.inventoryId,
      amount: charges.totalAmount,
      charges,
      stripePaymentIntentId: paymentIntent.id,
      productTitle: product.title,
    });

    await notifyWinnerAndBidders({
      auctionProduct,
      winnerId: winner._id.toString(),
      productTitle: product.title,
      invoiceId: invoice._id as Types.ObjectId,
      amount: charges.totalAmount,
    });
  } catch (error: unknown) {
    logger.error(
      {
        auctionProductId: auctionProduct._id.toString(),
        paymentIntentId: paymentIntent.id,
        error: buildErrorMessage(error),
      },
      'Winner was charged but the invoice or notifications failed - needs manual follow-up',
    );
  }

  logger.info(
    { auctionProductId: auctionProduct._id.toString(), paymentIntentId: paymentIntent.id },
    'Auction product payment succeeded',
  );

  return {
    auctionProductId: auctionProduct._id.toString(),
    status: auctionProduct.status,
    paymentStatus: auctionProduct.paymentStatus,
    message: 'Payment succeeded and item is ready for pickup',
  };
};

/**
 * Process pending payment retries
 * Called separately by cron to attempt retrying failed payments
 */
const processPendingPaymentRetries = async (): Promise<{
  processedCount: number;
  successCount: number;
  failureCount: number;
  executionTimeMs: number;
}> => {
  const startTime = Date.now();

  logger.info('Payment retry processing service started');

  try {
    const pendingRetries = await paymentService.getPendingPaymentRetries();

    if (pendingRetries.length === 0) {
      logger.info('No pending payment retries to process');
      return {
        processedCount: 0,
        successCount: 0,
        failureCount: 0,
        executionTimeMs: Date.now() - startTime,
      };
    }

    let successCount = 0;
    let failureCount = 0;

    for (const retry of pendingRetries) {
      try {
        const result = await paymentService.processPaymentRetry(retry._id.toString());

        if (result.success) {
          successCount++;

          await completeRetriedPayment(retry, result.paymentIntentId as string);

          logger.info(
            {
              auctionProductId: retry.auctionProductId.toString(),
              winnerId: retry.winnerId.toString(),
              paymentIntentId: result.paymentIntentId,
            },
            'Payment retry succeeded',
          );
        } else {
          failureCount++;
          logger.warn(
            {
              auctionProductId: retry.auctionProductId.toString(),
              winnerId: retry.winnerId.toString(),
              message: result.message,
            },
            'Payment retry failed - will be retried later',
          );
        }
      } catch (error) {
        failureCount++;
        logger.error(
          {
            auctionProductId: retry.auctionProductId.toString(),
            error: buildErrorMessage(error),
          },
          'Error processing payment retry',
        );
      }
    }

    // Cleanup: Mark stale failed retries
    await paymentService.finalizeFailedPaymentRetries();

    const executionTimeMs = Date.now() - startTime;

    logger.info(
      {
        processedCount: pendingRetries.length,
        successCount,
        failureCount,
        executionTimeMs,
      },
      'Payment retry processing completed',
    );

    return {
      processedCount: pendingRetries.length,
      successCount,
      failureCount,
      executionTimeMs,
    };
  } catch (error) {
    const executionTimeMs = Date.now() - startTime;
    logger.error(
      {
        error: buildErrorMessage(error),
        executionTimeMs,
      },
      'Payment retry processing failed',
    );

    return {
      processedCount: 0,
      successCount: 0,
      failureCount: 0,
      executionTimeMs,
    };
  }
};

const processLastHourSystemBids = async (): Promise<{ counterBidsPlaced: number; executionTimeMs: number }> => {
  const startTime = Date.now();
  const now = new Date();
  const oneHourFromNow = new Date(now.getTime() + 60 * 60 * 1000);

  const activeAuctionsInLastHour = await Auction.find({
    status: 'active',
    endsAt: { $gt: now, $lte: oneHourFromNow },
  }).select('_id endsAt');

  if (!activeAuctionsInLastHour.length) {
    return { counterBidsPlaced: 0, executionTimeMs: Date.now() - startTime };
  }

  const auctionIds = activeAuctionsInLastHour.map((a) => a._id);
  const systemUser = await getOrCreateSystemUser();

  const auctionProducts = await AuctionProduct.find({
    auctionId: { $in: auctionIds },
    status: 'active',
    'highestBid.amount': { $gt: 0 },
  });

  let counterBidsPlaced = 0;

  for (const ap of auctionProducts) {
    const baseProduct = await Product.findById(ap.productId).select('reservePrice');
    const effectiveReservePrice =
      ap.reservePrice != null && ap.reservePrice > 0
        ? ap.reservePrice
        : baseProduct?.reservePrice != null && baseProduct.reservePrice > 0
          ? baseProduct.reservePrice
          : 0;

    if (effectiveReservePrice <= 0 || ap.highestBid.amount >= effectiveReservePrice) continue;
    if (!ap.highestBid.bidder) continue;
    if (ap.highestBid.bidder.toString() === systemUser._id.toString()) continue;

    const currentCustomerBidAmount = ap.highestBid.amount;
    const systemAmount = Math.min(
      currentCustomerBidAmount + ap.bidIncrement,
      effectiveReservePrice,
    );

    const systemBid = await Bid.create({
      auctionId: ap.auctionId,
      auctionProductId: ap._id,
      productId: ap.productId,
      bidderId: systemUser._id,
      amount: systemAmount,
      isWinningBid: true,
      isSystemBid: true,
    });

    const previousBidId = ap.highestBid.bid;

    ap.highestBid = {
      bidder: systemUser._id as any,
      bid: systemBid._id as any,
      amount: systemAmount,
      placedAt: new Date(),
    };

    await ap.save();

    if (previousBidId) {
      await Bid.findByIdAndUpdate(previousBidId, { isWinningBid: false });
    }

    const parentAuction = activeAuctionsInLastHour.find(
      (a) => a._id.toString() === ap.auctionId.toString(),
    );

    emitAuctionBidUpdate(ap.auctionId.toString(), {
      auctionId: ap.auctionId.toString(),
      auctionProductId: ap._id.toString(),
      productId: ap.productId.toString(),
      amount: systemAmount,
      minimumNextBid: systemAmount + ap.bidIncrement,
      endsAt: parentAuction?.endsAt,
      placedAt: new Date(),
    });

    counterBidsPlaced++;
  }

  return {
    counterBidsPlaced,
    executionTimeMs: Date.now() - startTime,
  };
};

const auctionCronService = {
  activateDueAuctions,
  closeDueAuctions,
  processAuction,
  processAuctionProduct,
  assignWinner,
  processPayment,
  processPendingPaymentRetries,
  processLastHourSystemBids,
};

export default auctionCronService;
