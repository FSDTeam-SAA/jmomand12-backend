const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Types } = require('mongoose');
const { loadTs, query } = require('./helpers/load-ts.cjs');

const ids = [1, 2, 3].map(() => String(new Types.ObjectId()));

// Publishes an auction with three items and returns the starting bid saved for each.
async function publish(extra) {
  const products = ids.map((_id) => ({
    _id: new Types.ObjectId(_id), title: 'Item', type: 'for_auction', inventoryStatus: 'available',
  }));
  let lots;
  const service = loadTs('src/modules/auction/auction.service.ts', {
    '../../errors/AppError': loadTs('src/errors/AppError.ts'),
    '../../utils/pickupDays': loadTs('src/utils/pickupDays.ts'),
    '../../utils/product.utils': { generateAuctionId: async () => 'AUCTION-1' },
    '../product/product.model': { find: async () => products, updateMany: async () => {} },
    '../user/user.model': { User: { findOne: async () => ({}), find: () => query([]) } },
    '../settings/settings.model': { findOne: () => query(null) },
    './auction.model': {
      create: async (doc) => ({ ...doc, _id: new Types.ObjectId(), async populate() { return this; } }),
    },
    '../AuctionProduct/AuctionProduct.model': {
      distinct: async () => [], insertMany: async (docs) => { lots = docs; }, find: () => query([]),
    },
  }).default;
  await service.createAuction({
    products: ids, title: 'Daily sale', startingBid: 5, bidIncrement: 1,
    auctionSchedule: { startDate: '2027-01-05', startTime: '19:00', durationInDays: 1 }, ...extra,
  }, 'admin@example.com');
  return lots.map((lot) => lot.startingBid);
}

test('each item keeps its own starting bid, and items without one use the default', async () => {
  assert.deepEqual(await publish({ startingBids: { [ids[0]]: 20, [ids[1]]: 0 } }), [20, 0, 5]);
});

test('without individual bids every item uses the default', async () => {
  assert.deepEqual(await publish({}), [5, 5, 5]);
});

test('an invalid individual starting bid is rejected', async () => {
  for (const bad of [-1, '20', null]) {
    await assert.rejects(publish({ startingBids: { [ids[0]]: bad } }), /starting bid/i);
  }
});

test('a starting bid for an item outside the auction is rejected', async () => {
  await assert.rejects(publish({ startingBids: { [new Types.ObjectId()]: 20 } }), /not in this auction/);
});
