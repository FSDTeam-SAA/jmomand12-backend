import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import AppError from '../../errors/AppError';
import Product from '../product/product.model';
import { User } from '../user/user.model';
import Auction from './auction.model';
import { AuctionStatus, IAuction, IDayAvailability } from './auction.interface';
import { generateAuctionId } from '../../utils/product.utils';
import AuctionProduct from '../AuctionProduct/AuctionProduct.model';
import auctionCronService from '../../cron/services/auction-cron.service';
import { createNotification } from '../../socket/notification.service';
import Bid from '../bid/bid.model';
import Settings from '../settings/settings.model';
import { notifyBiddersOfCancellation } from './auction-cancellation.service';
import Invoice from '../invoice/invoice.model';
import PickupSchedule from '../pickupSchedule/pickupSchedule.model';

import { addDays, warehouseTimeToDate } from '../../utils/pickupDays';
import { getCache, setCache, getOrFetchWithCache, invalidateCachePattern } from '../../utils/redis.cache';

const AUCTION_PUBLISHABLE_STATUSES = ['available', 'unsold'] as const;
const LOCKING_AUCTION_PRODUCT_STATUSES = [
  'upcoming',
  'active',
  'payment_pending',
  'payment_failed',
  'sold',
] as const;

const toPlainObject = (value: any) =>
  value && typeof value.toObject === 'function' ? value.toObject() : value;

const getIdString = (value: any) => {
  const id = value?._id ?? value;
  return id ? String(id) : '';
};

const addAuctionProductMetadata = async (auctions: any[]) => {
  if (!auctions.length) return auctions;

  const auctionIds = auctions.map((auction) => auction._id);
  const auctionProducts = await AuctionProduct.find({ auctionId: { $in: auctionIds } }).lean();

  const auctionProductByAuctionAndProduct = new Map<string, any>();
  const auctionProductsByAuction = new Map<string, any[]>();
  for (const auctionProduct of auctionProducts) {
    const auctionId = String(auctionProduct.auctionId);
    const publicAuctionProduct = {
      ...auctionProduct,
      highestBid: {
        amount: auctionProduct.highestBid?.amount ?? 0,
        placedAt: auctionProduct.highestBid?.placedAt ?? null,
      },
      winner: null,
      paymentStatus: undefined,
      pickupStatus: undefined,
    };
    auctionProductByAuctionAndProduct.set(
      `${auctionId}:${auctionProduct.productId}`,
      publicAuctionProduct,
    );
    const existingAuctionProducts = auctionProductsByAuction.get(auctionId) ?? [];
    existingAuctionProducts.push(publicAuctionProduct);
    auctionProductsByAuction.set(auctionId, existingAuctionProducts);
  }

  return auctions.map((auction) => {
    const auctionObject = toPlainObject(auction);
    const products = Array.isArray(auctionObject.products) ? auctionObject.products : [];

    return {
      ...auctionObject,
      winner: null,
      products: products.map((product: any) => {
        const productObject = toPlainObject(product);
        const auctionProduct = auctionProductByAuctionAndProduct.get(
          `${auctionObject._id}:${getIdString(productObject)}`,
        );

        if (!auctionProduct) return productObject;

        const currentBid = auctionProduct.highestBid?.amount ?? 0;
        const effectiveReservePrice =
          auctionProduct.reservePrice ?? productObject.reservePrice ?? 0;
        const isReserveMet =
          effectiveReservePrice > 0 ? currentBid >= effectiveReservePrice : true;

        return {
          ...productObject,
          auctionProductId: auctionProduct._id,
          auctionProductStatus: auctionProduct.status,
          currentBid,
          soldPrice: auctionProduct.soldPrice,
          reservePrice: effectiveReservePrice > 0 ? effectiveReservePrice : productObject.reservePrice,
          isReserveMet,
          minimumNextBid:
            currentBid > 0
              ? currentBid + auctionProduct.bidIncrement
              : auctionProduct.startingBid,
        };
      }),
      auctionProducts: auctionProductsByAuction.get(String(auctionObject._id)) ?? [],
    };
  });
};

const resolveAuctionStatus = (startsAt: Date, endsAt: Date): AuctionStatus => {
  const now = new Date();

  if (now < startsAt) return 'upcoming';
  if (now >= startsAt && now < endsAt) {
    return 'active';
  }

  return 'ended';
};

// Checked before anything is saved, so a bad form never leaves a half-created auction behind.
const validateAuctionPayload = (payload: any) => {
  const fail = (message: string): never => {
    throw new AppError(message, StatusCodes.BAD_REQUEST);
  };
  const isWholeDays = (value: unknown) => Number.isInteger(value) && (value as number) >= 1;

  if (!payload.title?.trim()) fail('Please provide an auction title.');

  const schedule = payload.auctionSchedule;
  if (!schedule?.startDate || !schedule?.startTime) {
    fail('Please select the auction start date and time.');
  }
  if (Number.isNaN(warehouseTimeToDate(schedule.startDate, schedule.startTime).getTime())) {
    fail('Please choose a valid auction start date and time.');
  }
  if (!isWholeDays(schedule.durationInDays)) {
    fail('Please select an auction duration of at least 1 day.');
  }

  const startingBid = payload.startingBid;
  if (!Number.isFinite(startingBid) || startingBid < 0) {
    fail('Starting bid must be 0 or more.');
  }
  // Optional: starting bids for individual items, by product ID. Other items use startingBid.
  const itemIds = new Set((payload.products ?? []).map(String));
  for (const [productId, bid] of Object.entries(payload.startingBids ?? {})) {
    if (!itemIds.has(productId)) fail('A starting bid was set for an item that is not in this auction.');
    if (!Number.isFinite(bid) || (bid as number) < 0) fail('Each item starting bid must be 0 or more.');
  }
  if (!Number.isFinite(payload.bidIncrement) || payload.bidIncrement < 1) {
    fail('Bid increment must be at least $1.');
  }

  const pickup = payload.pickupSchedule;
  if (pickup) {
    if (!pickup.startDate || !pickup.endDate || !pickup.dailyStartTime || !pickup.dailyEndTime) {
      fail('Please fill in the pickup start/end dates and daily pickup times.');
    }
    const pickupStart = new Date(pickup.startDate).getTime();
    const pickupEnd = new Date(pickup.endDate).getTime();
    if (Number.isNaN(pickupStart) || Number.isNaN(pickupEnd)) {
      fail('Please choose valid pickup dates.');
    }
    if (pickupEnd < pickupStart) fail('Pickup end date cannot be before the start date.');
    if (!isWholeDays(pickup.durationInDays)) {
      fail('Please select a pickup duration of at least 1 day.');
    }
  }
};

// Puts items back in stock after their auction is cancelled or deleted, except items that
// were sold or that are already in another auction.
const returnProductsToStock = async (productIds: Types.ObjectId[], auctionId: Types.ObjectId) => {
  const lockedElsewhere = await AuctionProduct.distinct('productId', {
    productId: { $in: productIds },
    auctionId: { $ne: auctionId },
    status: { $in: LOCKING_AUCTION_PRODUCT_STATUSES },
  });

  await Product.updateMany(
    {
      _id: { $in: productIds, $nin: lockedElsewhere },
      inventoryStatus: { $in: ['auction_active', 'auction_ended', 'unsold', 'available'] },
    },
    { inventoryStatus: 'available' },
  );
};

const createAuction = async (payload: any, email: string) => {
  const admin = await User.findOne({ email });

  if (!admin) {
    throw new AppError('Admin account not found', StatusCodes.FORBIDDEN);
  }

  validateAuctionPayload(payload);

  const requestedProductIds: unknown[] = Array.isArray(payload.products) ? payload.products : [];
  const productIds = Array.from(new Set(requestedProductIds.map((productId) => String(productId))));

  if (!productIds.length) {
    throw new AppError('At least one product is required', StatusCodes.BAD_REQUEST);
  }

  if (productIds.some((productId) => !Types.ObjectId.isValid(productId))) {
    throw new AppError('One or more selected product IDs are invalid', StatusCodes.BAD_REQUEST);
  }

  const products = await Product.find({
    _id: { $in: productIds },
  });

  if (!products.length) {
    throw new AppError('Products not found', StatusCodes.NOT_FOUND);
  }

  if (products.length !== productIds.length) {
    throw new AppError('One or more selected products were not found', StatusCodes.NOT_FOUND);
  }

  const lockedAuctionProductIds = await AuctionProduct.distinct('productId', {
    productId: { $in: productIds },
    status: { $in: LOCKING_AUCTION_PRODUCT_STATUSES },
  });
  const lockedProductIds = new Set(lockedAuctionProductIds.map(String));

  const invalidProducts = products.filter(
    (product) =>
      product.type !== 'for_auction' ||
      lockedProductIds.has(product._id.toString()) ||
      !AUCTION_PUBLISHABLE_STATUSES.includes(
        product.inventoryStatus as (typeof AUCTION_PUBLISHABLE_STATUSES)[number],
      ),
  );

  if (invalidProducts.length) {
    const details = invalidProducts
      .map((product) => `${product.title} (${product.inventoryStatus})`)
      .join(', ');

    throw new AppError(
      `Only available or unsold auction products can be published. Invalid selections: ${details}`,
      StatusCodes.BAD_REQUEST,
    );
  }

  // The admin enters New York time, whatever time zone the server runs in.
  const { startDate, startTime, durationInDays } = payload.auctionSchedule;
  const startsAt = warehouseTimeToDate(startDate, startTime);
  const endsAt = warehouseTimeToDate(addDays(startDate, durationInDays), startTime);

  const status = resolveAuctionStatus(startsAt, endsAt);
  const buyerPremiumEnabled = Boolean(payload.buyerPremiumEnabled);
  const buyerPremiumAmount = Number(payload.buyerPremiumAmount ?? 0);

  if (buyerPremiumEnabled && (!Number.isFinite(buyerPremiumAmount) || buyerPremiumAmount < 0)) {
    throw new AppError('Buyer premium amount must be a non-negative number', StatusCodes.BAD_REQUEST);
  }

  // Lock in the current buyer's premium so later rate changes only affect newly
  // published auctions.
  const platformSettings = await Settings.findOne({ key: 'platform' })
    .select('buyerPremiumPercent')
    .lean();
  const buyerPremiumRate = platformSettings?.buyerPremiumPercent ?? 0;

  const auction = await Auction.create({
    auctionId: await generateAuctionId(),
    products: products.map((p) => p._id),
    title: payload.title,
    description: payload.description,
    startsAt,
    endsAt,
    durationInDays: payload.auctionSchedule.durationInDays,
    status,
    pickupSchedule: payload.pickupSchedule,
    buyerPremiumEnabled,
    buyerPremiumAmount: buyerPremiumEnabled ? buyerPremiumAmount : 0,
    buyerPremiumRate,
  });

  await AuctionProduct.insertMany(
    products.map((product) => {
      const effectiveReservePrice =
        payload.reservePrice != null ? payload.reservePrice : product.reservePrice;
      return {
        auctionId: auction._id,
        productId: product._id,
        startingBid: payload.startingBids?.[String(product._id)] ?? payload.startingBid,
        ...(effectiveReservePrice != null ? { reservePrice: effectiveReservePrice } : {}),
        bidIncrement: payload.bidIncrement,
        status: auction.status,
      };
    }),
  );

  await Product.updateMany(
    {
      _id: {
        $in: products.map((p) => p._id),
      },
    },
    {
      inventoryStatus: status === 'ended' ? 'auction_ended' : 'auction_active',
    },
  );

  const populatedAuction = await auction.populate('products');
  const [auctionWithProductMetadata] = await addAuctionProductMetadata([populatedAuction]);

  if (status === 'upcoming') {
    const users = await User.find({ role: 'user', isBlocked: false, isSuspend: false }).select('_id');
    await Promise.all(
      users.map((user) =>
        createNotification({
          to: new Types.ObjectId(user._id.toString()),
          id: auction._id as Types.ObjectId,
          type: 'upcoming_auction',
          message: `Upcoming auction scheduled: ${auction.title}`,
        }),
      ),
    );
  }

  return auctionWithProductMetadata;
};

const getActiveAuctions = async (query: Record<string, unknown>) => {
  const { page = 1, limit = 10 } = query;

  const pageNumber = Number(page);
  const limitNumber = Number(limit);

  const cacheKey = `cache:auction:active:p${pageNumber}:l${limitNumber}`;

  return getOrFetchWithCache(
    cacheKey,
    async () => {
      const skip = (pageNumber - 1) * limitNumber;

      const [auctions, total] = await Promise.all([
        Auction.find({ status: 'active' })
          .populate('products')
          .sort({ startsAt: 1 })
          .skip(skip)
          .limit(limitNumber),

        Auction.countDocuments({
          status: 'active',
        }),
      ]);

      const data = await addAuctionProductMetadata(auctions);

      return {
        meta: {
          page: pageNumber,
          limit: limitNumber,
          total,
          totalPage: Math.ceil(total / limitNumber),
        },
        data,
      };
    },
    5,
  );
};

const getAllAuctions = async (query: Record<string, unknown>) => {
  const {
    status,
    searchTerm,
    page = 1,
    limit = 10,
    sortBy = 'startsAt',
    sortOrder = 'desc',
  } = query;

  const filter: Record<string, unknown> = {};

  // Status Filter
  if (status) {
    filter.status = status;
  }

  // Search
  if (searchTerm) {
    filter.$or = [
      {
        auctionId: {
          $regex: searchTerm,
          $options: 'i',
        },
      },
      {
        title: {
          $regex: searchTerm,
          $options: 'i',
        },
      },
    ];
  }

  const pageNumber = Number(page);
  const limitNumber = Number(limit);

  const skip = (pageNumber - 1) * limitNumber;

  const sort: Record<string, 1 | -1> = {
    [String(sortBy)]: sortOrder === 'asc' ? 1 : -1,
  };

  const [auctions, total] = await Promise.all([
    Auction.find(filter)
      .populate('products')
      .sort(sort)
      .skip(skip)
      .limit(limitNumber),

    Auction.countDocuments(filter),
  ]);

  const data = await addAuctionProductMetadata(auctions);

  return {
    meta: {
      page: pageNumber,
      limit: limitNumber,
      total,
      totalPage: Math.ceil(total / limitNumber),
    },
    data,
  };
};

const getAuctionDetails = async (id: string) => {
  const cacheKey = `cache:auction:details:${id}`;

  return getOrFetchWithCache(
    cacheKey,
    async () => {
      const auction = await Auction.findById(id).populate('products');

      if (!auction) {
        throw new AppError('Auction not found', StatusCodes.NOT_FOUND);
      }

      const [auctionWithProductMetadata] = await addAuctionProductMetadata([auction]);
      return auctionWithProductMetadata;
    },
    3,
  );
};

const getUpcomingAuctions = async (query: Record<string, unknown>) => {
  const { page = 1, limit = 10 } = query;

  const pageNumber = Number(page);
  const limitNumber = Number(limit);

  const cacheKey = `cache:auction:upcoming:p${pageNumber}:l${limitNumber}`;

  return getOrFetchWithCache(
    cacheKey,
    async () => {
      const skip = (pageNumber - 1) * limitNumber;
      const filter = { status: 'upcoming' };

      const [auctions, total] = await Promise.all([
        Auction.find(filter)
          .populate('products')
          .sort({ startsAt: 1 })
          .skip(skip)
          .limit(limitNumber),

        Auction.countDocuments(filter),
      ]);

      const data = await addAuctionProductMetadata(auctions);

      return {
        meta: {
          page: pageNumber,
          limit: limitNumber,
          total,
          totalPage: Math.ceil(total / limitNumber),
        },
        data,
      };
    },
    30, // 30 Seconds TTL for upcoming auctions catalog
  );
};

const getClosingSoonAuctions = async (query: Record<string, unknown>) => {
  const { page = 1, limit = 10 } = query;

  const pageNumber = Number(page);
  const limitNumber = Number(limit);

  const cacheKey = `cache:auction:closingsoon:p${pageNumber}:l${limitNumber}`;

  return getOrFetchWithCache(
    cacheKey,
    async () => {
      const skip = (pageNumber - 1) * limitNumber;

      const now = new Date();
      const threeDaysLater = new Date(now);
      threeDaysLater.setDate(threeDaysLater.getDate() + 3);

      const filter = {
        status: 'active',
        endsAt: { $gt: now, $lte: threeDaysLater },
      };

      const [auctions, total] = await Promise.all([
        Auction.find(filter)
          .populate('products')
          .sort({ endsAt: 1 })
          .skip(skip)
          .limit(limitNumber),

        Auction.countDocuments(filter),
      ]);

      const auctionsWithProductMetadata = await addAuctionProductMetadata(auctions);
      const data = auctionsWithProductMetadata.map((auction) => {
        const auctionObj = toPlainObject(auction);
        const timeRemaining = Math.max(
          0,
          Math.floor((new Date(auctionObj.endsAt).getTime() - now.getTime()) / 1000),
        );
        return { ...auctionObj, timeRemaining };
      });

      return {
        meta: {
          page: pageNumber,
          limit: limitNumber,
          total,
          totalPage: Math.ceil(total / limitNumber),
        },
        data,
      };
    },
    5, // 5 Seconds TTL for live closing soon auctions
  );
};

const getClosedAuctions = async (query: Record<string, unknown>) => {
  const { page = 1, limit = 10 } = query;

  const pageNumber = Number(page);
  const limitNumber = Number(limit);

  const cacheKey = `cache:auction:closed:p${pageNumber}:l${limitNumber}`;

  return getOrFetchWithCache(
    cacheKey,
    async () => {
      const skip = (pageNumber - 1) * limitNumber;
      const filter = { status: 'ended' };

      const [auctions, total] = await Promise.all([
        Auction.find(filter)
          .populate('products')
          .sort({ endsAt: -1 })
          .skip(skip)
          .limit(limitNumber),

        Auction.countDocuments(filter),
      ]);

      const data = await addAuctionProductMetadata(auctions);

      return {
        meta: {
          page: pageNumber,
          limit: limitNumber,
          total,
          totalPage: Math.ceil(total / limitNumber),
        },
        data,
      };
    },
    60, // 60 Seconds TTL for ended/closed auction history
  );
};

const updateAuction = async (id: string, data: Partial<IAuction>) => {
  const auction = await Auction.findByIdAndUpdate(id, data, {
    new: true,
    runValidators: true,
  }).populate('products');

  if (!auction) {
    throw new AppError('Auction not found', StatusCodes.NOT_FOUND);
  }

  const [auctionWithProductMetadata] = await addAuctionProductMetadata([auction]);
  return auctionWithProductMetadata;
};

const cancelAuction = async (id: string, reason?: string) => {
  const trimmedReason = (reason || '').trim();
  if (trimmedReason.length < 5) {
    throw new AppError('Please enter a reason (at least 5 characters).', StatusCodes.BAD_REQUEST);
  }

  const auction = await Auction.findById(id);
  if (!auction) {
    throw new AppError('Auction not found', StatusCodes.NOT_FOUND);
  }

  if (['sold', 'payment_pending', 'payment_failed'].includes(auction.status)) {
    throw new AppError('Auction cannot be cancelled after payment processing starts', StatusCodes.BAD_REQUEST);
  }

  // Lots that can still have bidders: they are told why the auction was cancelled.
  const lotsToNotify = await AuctionProduct.find({
    auctionId: auction._id,
    status: { $in: ['upcoming', 'active'] },
  }).populate('productId', 'title');

  auction.status = 'cancelled';
  auction.cancelReason = trimmedReason;
  auction.cancelledAt = new Date();
  await auction.save();

  // Lots that are already sold or awaiting payment keep their status, and their items stay
  // out of stock.
  const lotsToCancel = await AuctionProduct.find({
    auctionId: auction._id,
    status: { $nin: ['sold', 'payment_pending', 'payment_failed', 'cancelled'] },
  }).select('productId');
  await AuctionProduct.updateMany(
    { _id: { $in: lotsToCancel.map((lot) => lot._id) } },
    { status: 'cancelled', cancelReason: trimmedReason, cancelledAt: new Date() },
  );
  await returnProductsToStock(
    lotsToCancel.map((lot) => lot.productId as Types.ObjectId),
    auction._id as Types.ObjectId,
  );
  void invalidateCachePattern('cache:auction:*');

  // Bids are not deleted, so the bid history is preserved.
  await Promise.all(
    lotsToNotify.map((lot) =>
      notifyBiddersOfCancellation({
        auctionProductId: lot._id as Types.ObjectId,
        productTitle: (lot.productId as any)?.title || auction.title,
        reason: trimmedReason,
      }),
    ),
  );

  const populatedAuction = await auction.populate('products');
  const [auctionWithProductMetadata] = await addAuctionProductMetadata([populatedAuction]);
  return auctionWithProductMetadata;
};

const deleteAuction = async (id: string) => {
  const auction = await Auction.findById(id);
  if (!auction) {
    throw new AppError('Auction not found', StatusCodes.NOT_FOUND);
  }

  if (['active', 'payment_pending', 'payment_failed', 'sold'].includes(auction.status)) {
    throw new AppError(
      `An auction that is "${auction.status}" cannot be deleted. Cancel or close it first.`,
      StatusCodes.BAD_REQUEST,
    );
  }

  const [hasBids, hasInvoices, hasPickups, soldLot] = await Promise.all([
    Bid.exists({ auctionId: auction._id }),
    Invoice.exists({ auction: auction._id }),
    PickupSchedule.exists({ auctionId: auction._id }),
    AuctionProduct.exists({
      auctionId: auction._id,
      status: { $in: ['active', 'payment_pending', 'payment_failed', 'sold'] },
    }),
  ]);

  if (hasBids || hasInvoices || hasPickups || soldLot) {
    throw new AppError(
      'This auction has bids, invoices or pickups, so it cannot be deleted. Cancel it instead to keep the records.',
      StatusCodes.BAD_REQUEST,
    );
  }

  await AuctionProduct.deleteMany({ auctionId: auction._id });
  await returnProductsToStock(
    auction.products as Types.ObjectId[],
    auction._id as Types.ObjectId,
  );
  await Auction.findByIdAndDelete(auction._id);
  void invalidateCachePattern('cache:auction:*');

  return { _id: auction._id, auctionId: auction.auctionId };
};

const closeAuction = async (id: string) => {
  const auction = await Auction.findById(id);
  if (!auction) {
    throw new AppError('Auction not found', StatusCodes.NOT_FOUND);
  }

  if (auction.status !== 'active') {
    throw new AppError('Only active auctions can be closed manually', StatusCodes.BAD_REQUEST);
  }

  const result = await auctionCronService.processAuction(auction);
  if (result.alreadyClosed) {
    throw new AppError('This auction is already being closed.', StatusCodes.CONFLICT);
  }
  return result;
};

const VALID_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const getNextWeekdayDate = (dayIndex: number): Date => {
  const today = new Date();
  const currentDayIndex = today.getDay();

  let daysUntilTarget = dayIndex - currentDayIndex;
  if (daysUntilTarget < 0) daysUntilTarget += 7;

  const targetDate = new Date(today);
  targetDate.setDate(today.getDate() + daysUntilTarget);
  targetDate.setHours(0, 0, 0, 0);
  return targetDate;
};

const formatDate = (date: Date): string => date.toISOString().split('T')[0];

const getAuctionsByDay = async (dayName?: string) => {
  if (dayName) {
    const normalized = dayName.toLowerCase();

    if (!VALID_DAYS.includes(normalized as (typeof VALID_DAYS)[number])) {
      throw new AppError(
        `Invalid day name: ${dayName}. Must be one of: ${VALID_DAYS.join(', ')}`,
        StatusCodes.BAD_REQUEST,
      );
    }
  }

  const availableDays: IDayAvailability[] = [];

  // JS getDay(): 0=Sun, 1=Mon, 2=Tue, 3=Wed, 4=Thu, 5=Fri, 6=Sat
  // Display order: Mon(1), Tue(2), Wed(3), Thu(4), Fri(5), Sat(6), Sun(0)
  const dayOrder = [1, 2, 3, 4, 5, 6, 0];

  for (const dayIndex of dayOrder) {
    const nextDate = getNextWeekdayDate(dayIndex);
    const nextDateEnd = new Date(nextDate);
    nextDateEnd.setHours(23, 59, 59, 999);

    const auctionCount = await Auction.countDocuments({
      status: 'active',
      startsAt: { $lte: nextDateEnd },
      endsAt: { $gte: nextDate },
    });

    if (auctionCount > 0) {
      availableDays.push({
        day: DAY_NAMES[dayIndex],
        date: formatDate(nextDate),
        auctionCount,
      });
    }
  }

  let selectedDay = null;
  let auctions = null;

  if (dayName) {
    const normalized = dayName.toLowerCase();
    const dayIndex = (VALID_DAYS as readonly string[]).indexOf(normalized);
    const jsDayIndex = dayIndex === 0 ? 6 : dayIndex - 1; // Convert Mon=0 to JS 1, etc.
    const actualJsDayIndex = dayOrder[jsDayIndex];

    const nextDate = getNextWeekdayDate(actualJsDayIndex);
    const nextDateEnd = new Date(nextDate);
    nextDateEnd.setHours(23, 59, 59, 999);

    const matchingAuctions = await Auction.find({
      status: 'active',
      startsAt: { $lte: nextDateEnd },
      endsAt: { $gte: nextDate },
    }).populate('products');

    const auctionsWithProducts = await Promise.all(
      matchingAuctions.map(async (auction) => {
        const products = await AuctionProduct.find({ auctionId: auction._id })
          .populate('productId');

        return {
          ...auction.toObject(),
          winner: null,
          products: products.map((product) => {
            const item = product.toObject();
            return {
              ...item,
              highestBid: {
                amount: item.highestBid?.amount ?? 0,
                placedAt: item.highestBid?.placedAt ?? null,
              },
              winner: null,
              paymentStatus: undefined,
              pickupStatus: undefined,
            };
          }),
        };
      }),
    );

    selectedDay = {
      day: DAY_NAMES[actualJsDayIndex],
      date: formatDate(nextDate),
    };
    auctions = auctionsWithProducts;
  }

  return {
    availableDays,
    selectedDay,
    auctions,
  };
};

const auctionService = {
  createAuction,
  getActiveAuctions,
  getAllAuctions,
  getAuctionDetails,
  getUpcomingAuctions,
  getClosingSoonAuctions,
  getClosedAuctions,
  getAuctionsByDay,
  updateAuction,
  cancelAuction,
  deleteAuction,
  closeAuction,
};

export default auctionService;
