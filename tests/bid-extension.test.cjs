const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Types } = require('mongoose');
const { loadTs, query } = require('./helpers/load-ts.cjs');

// One live lot (current bid $50, increment $5) whose auction closes in `secondsLeft`.
function buildLot({ secondsLeft, outbidMeanwhile = false, closedMeanwhile = false, reservePrice = 0 }) {
  const userId = new Types.ObjectId();
  const endsAt = new Date(Date.now() + secondsLeft * 1000);
  const auction = { _id: new Types.ObjectId(), status: 'active', endsAt };
  // The stored auction, separate from the copy the service reads.
  const stored = { status: closedMeanwhile ? 'ended' : 'active', endsAt };
  const lot = {
    _id: new Types.ObjectId(), auctionId: auction._id, productId: new Types.ObjectId(),
    status: 'active', startingBid: 10, bidIncrement: 5, reservePrice,
    highestBid: { amount: 50, bidder: new Types.ObjectId() },
  };
  const emitted = [];
  const service = loadTs('src/modules/bid/bid.service.ts', {
    '../../errors/AppError': loadTs('src/errors/AppError.ts'),
    '../user/user.model': {
      User: { findOne: async () => ({ _id: userId, hasDefaultPaymentMethod: true, defaultPaymentMethodId: 'pm_1' }) },
    },
    '../user/user.utils': { getOrCreateSystemUser: async () => ({ _id: new Types.ObjectId() }) },
    '../AuctionProduct/AuctionProduct.model': {
      findById: async () => lot,
      findOneAndUpdate: async () => (outbidMeanwhile ? null : lot),
      findByIdAndUpdate: async () => lot,
    },
    '../auction/auction.model': {
      findById: async () => ({ ...auction, async save() { stored.endsAt = this.endsAt; } }),
      findOneAndUpdate: async (filter, update) => {
        if (filter.status && filter.status !== stored.status) return null;
        Object.assign(stored, update.$set);
        return { ...stored };
      },
    },
    '../product/product.model': { findById: () => query({}) },
    './bid.model': {
      create: async (bid) => ({ _id: new Types.ObjectId(), ...bid }),
      findByIdAndUpdate: async () => {}, updateMany: async () => {},
    },
    '../../queues/outbid-email.producer': { enqueueOutbidEmailNotification: async () => {} },
    '../../socket/notification.service': { emitAuctionBidUpdate: (id, payload) => emitted.push(payload) },
    '../../utils/redis.cache': { invalidateCachePattern: async () => {} },
  }).default;
  return {
    emitted,
    bid: (amount) => service.addBid('a@example.com', { auctionProductId: lot._id, amount }),
    extendedBy: () => (stored.endsAt - endsAt) / 1000,
  };
}

test('a bid that is too low does not extend the auction', async () => {
  const lot = buildLot({ secondsLeft: 30 });
  await assert.rejects(lot.bid(51), /Minimum bid amount is 55/);
  assert.equal(lot.extendedBy(), 0);
});

test('a bid that loses to a simultaneous higher bid does not extend the auction', async () => {
  const lot = buildLot({ secondsLeft: 30, outbidMeanwhile: true });
  await assert.rejects(lot.bid(55), /Minimum bid amount has changed/);
  assert.equal(lot.extendedBy(), 0);
});

test('an accepted bid in the last minute extends the auction by 59 seconds', async () => {
  const lot = buildLot({ secondsLeft: 30 });
  await lot.bid(55);
  assert.equal(lot.extendedBy(), 59);
  assert.ok(lot.emitted[0].endsAt.getTime() > Date.now() + 80_000);
});

test('an accepted bid before the last minute does not extend the auction', async () => {
  const lot = buildLot({ secondsLeft: 300 });
  await lot.bid(55);
  assert.equal(lot.extendedBy(), 0);
});

test('an auction that closed while the bid was processed is not reopened', async () => {
  const lot = buildLot({ secondsLeft: 1, closedMeanwhile: true });
  await lot.bid(55);
  assert.equal(lot.extendedBy(), 0);
});

test('a system counter-bid still goes out with the extended closing time', async () => {
  const lot = buildLot({ secondsLeft: 30, reservePrice: 100 });
  await lot.bid(55);
  assert.equal(lot.emitted.length, 2);
  assert.equal(lot.emitted[1].amount, 60);
  assert.equal(lot.extendedBy(), 59);
});
