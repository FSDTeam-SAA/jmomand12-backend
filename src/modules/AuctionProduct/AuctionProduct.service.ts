import { Types } from 'mongoose';
import { StatusCodes } from 'http-status-codes';
import AuctionProduct from './AuctionProduct.model';
import Bid from '../bid/bid.model';
import AppError from '../../errors/AppError';
import Auction from '../auction/auction.model';
import Product from '../product/product.model';
import { User } from '../user/user.model';
import { invalidateCachePattern } from '../../utils/redis.cache';
import { notifyBiddersOfCancellation } from '../auction/auction-cancellation.service';

const toPublicAuctionProduct = (auctionProduct: any) => {
  const item = auctionProduct.toObject();
  const { paymentStatus, pickupStatus, cancelledBy, ...publicItem } = item;
  void paymentStatus;
  void pickupStatus;
  void cancelledBy;
  return {
    ...publicItem,
    highestBid: {
      amount: item.highestBid?.amount ?? 0,
      placedAt: item.highestBid?.placedAt ?? null,
    },
    winner: undefined,
  };
};

const getProductsByAuctionId = async (auctionId: string) => {
  const result = await AuctionProduct.find({
    auctionId: new Types.ObjectId(auctionId),
  }).populate('productId');

  return result.map(toPublicAuctionProduct);
};

const getSingleAuctionProduct = async (auctionProductId: string) => {
  if (!Types.ObjectId.isValid(auctionProductId)) {
    throw new AppError('Invalid auction product id', StatusCodes.BAD_REQUEST);
  }

  const auctionProduct =
    (await AuctionProduct.findById(auctionProductId)
      .populate('productId')
      .populate('auctionId', 'auctionId title description startsAt endsAt status')) ||
    (await AuctionProduct.findOne({ productId: new Types.ObjectId(auctionProductId) })
      .sort({ createdAt: -1 })
      .populate('productId')
      .populate('auctionId', 'auctionId title description startsAt endsAt status'));

  if (!auctionProduct) {
    throw new AppError('Auction product not found', StatusCodes.NOT_FOUND);
  }

  const product = auctionProduct.productId as any;
  const auction = auctionProduct.auctionId as any;
  const currentBid = auctionProduct.highestBid?.amount ?? 0;
  const minimumNextBid =
    currentBid > 0 ? currentBid + auctionProduct.bidIncrement : auctionProduct.startingBid;

  const bids = await Bid.find({
    auctionProductId: auctionProduct._id,
    isAccepted: { $ne: false },
    amount: { $lte: currentBid },
  })
    .select('bidderId amount createdAt isSystemBid')
    .sort({ amount: -1, createdAt: -1 })
    .lean();
  const seenBidders = new Set<string>();
  const topBids = bids.filter((bid) => {
    const bidderId = String(bid.bidderId);
    if (seenBidders.has(bidderId)) return false;
    seenBidders.add(bidderId);
    return true;
  });
  const bidHistory = topBids.map((bid) => ({
    amount: bid.amount,
    placedAt: bid.createdAt,
  }));
  const customerBids = bids.filter((bid) => !bid.isSystemBid);
  const totalBidders = new Set(customerBids.map((bid) => String(bid.bidderId))).size;
  const totalBids = customerBids.length;

  return {
    auctionProductId: auctionProduct._id,
    status: auctionProduct.status,
    canBid: auctionProduct.status === 'active',
    startingBid: auctionProduct.startingBid,
    reservePrice: auctionProduct.reservePrice,
    bidIncrement: auctionProduct.bidIncrement,
    highestBid: {
      amount: currentBid,
      placedAt: auctionProduct.highestBid?.placedAt ?? null,
    },
    bidHistory,
    totalBidders,
    totalBids,
    minimumNextBid,
    closedAt: auctionProduct.closedAt ?? null,
    auction: auction
      ? {
          _id: auction._id,
          auctionId: auction.auctionId,
          title: auction.title,
          description: auction.description,
          startsAt: auction.startsAt,
          endsAt: auction.endsAt,
          status: auction.status,
        }
      : null,
    product: product
      ? {
          _id: product._id,
          inventoryId: product.inventoryId,
          title: product.title,
          description: product.description,
          category: product.category,
          condition: product.condition,
          day: product.day,
          reservePrice: product.reservePrice,
          retailPrice: product.retailPrice,
          inventoryStatus: product.inventoryStatus,
          images: product.images,
          totalReview: product.totalReview,
          type: product.type,
          color: product.color,
          quantity: product.quantity,
          averageReview: product.averageReview,
          manufacturer: product.manufacturer,
          createdAt: product.createdAt,
          updatedAt: product.updatedAt,
        }
      : null,
  };
};

const getAllActiveAuction = async () => {
  const result = await AuctionProduct.find({ status: 'active' })
    .populate('productId')
    .populate('auctionId', 'auctionId startsAt endsAt');

  return result.map((auctionProduct) => {
    const item = auctionProduct.toObject();
    return {
      ...item,
      highestBid: {
        amount: item.highestBid?.amount ?? 0,
        placedAt: item.highestBid?.placedAt ?? null,
      },
      winner: undefined,
      paymentStatus: undefined,
      pickupStatus: undefined,
    };
  });
};

// Admin withdraws one item from an auction. Bids are kept; bidders are told why.
const withdrawAuctionProduct = async (id: string, reason: string, adminEmail: string) => {
  const trimmedReason = (reason || '').trim();
  if (trimmedReason.length < 5) {
    throw new AppError('Please enter a reason (at least 5 characters).', StatusCodes.BAD_REQUEST);
  }

  const lot = await AuctionProduct.findById(id).populate('productId', 'title');
  if (!lot) {
    throw new AppError('Auction item not found', StatusCodes.NOT_FOUND);
  }

  if (!['upcoming', 'active'].includes(lot.status)) {
    throw new AppError(
      `Only upcoming or live items can be withdrawn (this one is "${lot.status}").`,
      StatusCodes.BAD_REQUEST,
    );
  }

  const admin = await User.findOne({ email: adminEmail }).select('_id');
  const product: any = lot.productId;
  const productId = product?._id ?? lot.productId;

  lot.status = 'cancelled';
  lot.cancelReason = trimmedReason;
  lot.cancelledAt = new Date();
  if (admin) lot.cancelledBy = new Types.ObjectId(String(admin._id));
  await lot.save();

  // The item goes back to inventory and leaves the auction's product list so the
  // auction start job does not mark it as live again. The lot and its bids remain.
  await Promise.all([
    Product.findByIdAndUpdate(productId, { inventoryStatus: 'available' }),
    Auction.updateOne({ _id: lot.auctionId }, { $pull: { products: productId } }),
  ]);
  void invalidateCachePattern('cache:auction:*');

  const notified = await notifyBiddersOfCancellation({
    auctionProductId: lot._id as Types.ObjectId,
    productTitle: product?.title || 'an item',
    reason: trimmedReason,
  });

  return { _id: lot._id, status: lot.status, cancelReason: lot.cancelReason, biddersNotified: notified };
};

const auctionProductService = {
  withdrawAuctionProduct,
  getProductsByAuctionId,
  getSingleAuctionProduct,
  getAllActiveAuction,
};

export default auctionProductService;
