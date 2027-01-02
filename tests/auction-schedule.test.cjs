const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Types } = require('mongoose');
const { loadTs, query } = require('./helpers/load-ts.cjs');

// Creates an auction through the service and returns the document it would save.
async function schedule(startDate, startTime, durationInDays = 1) {
  const product = { _id: new Types.ObjectId(), title: 'Desk', type: 'for_auction', inventoryStatus: 'available' };
  let saved;
  const service = loadTs('src/modules/auction/auction.service.ts', {
    '../../errors/AppError': loadTs('src/errors/AppError.ts'),
    '../../utils/pickupDays': loadTs('src/utils/pickupDays.ts'),
    '../../utils/product.utils': { generateAuctionId: async () => 'AUCTION-1' },
    '../product/product.model': { find: async () => [product], updateMany: async () => {} },
    '../user/user.model': { User: { findOne: async () => ({}), find: () => query([]) } },
    '../settings/settings.model': { findOne: () => query(null) },
    './auction.model': {
      create: async (doc) => {
        saved = doc;
        return { ...doc, _id: new Types.ObjectId(), async populate() { return this; } };
      },
    },
    '../AuctionProduct/AuctionProduct.model': {
      distinct: async () => [], insertMany: async () => {}, find: () => query([]),
    },
  }).default;
  await service.createAuction({
    products: [String(product._id)], title: 'Sale', startingBid: 5, bidIncrement: 1,
    auctionSchedule: { startDate, startTime, durationInDays },
  }, 'admin@example.com');
  return { start: saved.startsAt.toISOString(), end: saved.endsAt.toISOString() };
}

test('the start time entered in the admin is New York time (winter)', async () => {
  assert.deepEqual(await schedule('2026-12-31', '22:25'), {
    start: '2027-01-01T03:25:00.000Z', end: '2027-01-02T03:25:00.000Z',
  });
});

test('the start time entered in the admin is New York time (summer)', async () => {
  assert.deepEqual(await schedule('2027-07-01', '19:00', 3), {
    start: '2027-07-01T23:00:00.000Z', end: '2027-07-04T23:00:00.000Z',
  });
});

test('an auction running across a clock change still closes at the same time of day', async () => {
  // Clocks go forward on Sun Mar 14 2027.
  assert.deepEqual(await schedule('2027-03-13', '19:00'), {
    start: '2027-03-14T00:00:00.000Z', end: '2027-03-14T23:00:00.000Z',
  });
  // Clocks go back on Sun Nov 7 2027.
  assert.deepEqual(await schedule('2027-11-06', '19:00'), {
    start: '2027-11-06T23:00:00.000Z', end: '2027-11-08T00:00:00.000Z',
  });
});

test('an impossible start date is rejected', async () => {
  await assert.rejects(schedule('2027-13-40', '19:00'), /valid auction start date/);
});
