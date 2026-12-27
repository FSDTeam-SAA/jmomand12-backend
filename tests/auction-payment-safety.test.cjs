const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Types } = require('mongoose');
const { loadTs, query } = require('./helpers/load-ts.cjs');

const logger = { info() {}, warn() {}, error() {} };

// One live auction with a single winning bid, and fakes that record every charge.
function buildAuction({ createPaidInvoice, chargeError } = {}) {
  const auction = { _id: new Types.ObjectId(), status: 'active' };
  const winner = {
    _id: new Types.ObjectId(), hasDefaultPaymentMethod: true,
    defaultPaymentMethodId: 'pm_1', stripeCustomerId: 'cus_1',
  };
  const product = { _id: new Types.ObjectId(), title: 'Desk', inventoryId: 'PRD-1', inventoryStatus: 'auction_active' };
  const lot = {
    _id: new Types.ObjectId(), auctionId: auction._id, productId: product._id, status: 'active',
    highestBid: { amount: 100, bidder: winner._id }, async save() {},
  };
  const calls = { charges: [], retries: [], failedInvoices: [] };

  const cron = loadTs('src/cron/services/auction-cron.service.ts', {
    '../../logger': logger,
    '../../errors/AppError': loadTs('src/errors/AppError.ts'),
    '../../modules/auction/auction.model': {
      findOneAndUpdate: async (filter, update) => {
        if (auction.status !== filter.status) return null;
        Object.assign(auction, update);
        return auction;
      },
      findById: () => query({ buyerPremiumRate: 0 }),
    },
    '../../modules/AuctionProduct/AuctionProduct.model': { find: async () => [lot] },
    '../../modules/product/product.model': {
      findById: () => query(product),
      findByIdAndUpdate: async (id, changes) => Object.assign(product, changes),
    },
    '../../modules/user/user.model': { User: { findById: async () => winner } },
    '../../modules/settings/settings.model': { findOneAndUpdate: async () => ({}) },
    '../../modules/bid/bid.model': { distinct: async () => [winner._id] },
    '../../modules/invoice/invoice.utils': loadTs('src/modules/invoice/invoice.utils.ts'),
    '../../modules/invoice/invoice.service': {
      createPaidInvoice: createPaidInvoice || (async () => ({ _id: new Types.ObjectId() })),
      createFailedPaymentInvoice: async (params) => { calls.failedInvoices.push(params); },
    },
    '../../modules/payment/payment.service': {
      chargeSavedPaymentMethod: async (params) => {
        calls.charges.push(params);
        if (chargeError) throw chargeError;
        return { id: 'pi_1' };
      },
      createPaymentRetry: async (params) => { calls.retries.push(params); },
    },
    '../../socket/notification.service': {
      createNotification: async () => {}, emitAuctionStatusUpdate() {}, emitAuctionBidUpdate() {},
    },
  }).default;

  return { auction, lot, product, calls, cron };
}

test('closing the same auction several times at once charges the winner once', async () => {
  const w = buildAuction();
  const results = await Promise.all([1, 2, 3].map(() => w.cron.processAuction({ _id: w.auction._id })));

  assert.equal(w.calls.charges.length, 1);
  assert.equal(results.filter((result) => result.alreadyClosed).length, 2);
  assert.equal(w.lot.status, 'sold');
});

test('an invoice failure after a successful charge never queues a second charge', async () => {
  const w = buildAuction({ createPaidInvoice: async () => { throw new Error('E11000 duplicate key'); } });
  await w.cron.processAuction({ _id: w.auction._id });

  assert.equal(w.calls.charges.length, 1);
  assert.equal(w.calls.retries.length, 0);
  assert.equal(w.lot.paymentStatus, 'paid');
  assert.equal(w.product.inventoryStatus, 'ready_for_pickup');
});

test('a declined card still queues a retry and records a failed invoice', async () => {
  const w = buildAuction({ chargeError: new Error('Card was declined') });
  await w.cron.processAuction({ _id: w.auction._id });

  assert.equal(w.lot.status, 'payment_failed');
  assert.equal(w.calls.retries.length, 1);
  assert.equal(w.calls.failedInvoices.length, 1);
});

test('simultaneous document numbers are unique and continue from the highest existing one', async () => {
  const year = new Date().getFullYear();
  const counters = new Map();
  const { nextYearlyNumber } = loadTs('src/utils/sequence.ts', {
    '../modules/counter/counter.model': {
      findOneAndUpdate: async ({ _id }, { $inc }) => {
        if (!counters.has(_id)) return null;
        counters.set(_id, counters.get(_id) + $inc.seq);
        return { seq: counters.get(_id) };
      },
      updateOne: async ({ _id }, { $max }) => {
        counters.set(_id, Math.max(counters.get(_id) ?? 0, $max.seq));
      },
    },
  });
  const latest = query({ orderNumber: `ORD-${year}-1041` });
  latest.collation = () => latest;

  const numbers = await Promise.all(
    Array.from({ length: 5 }, () => nextYearlyNumber('ORD', { findOne: () => latest }, 'orderNumber')),
  );

  assert.deepEqual([...numbers].sort(), [1042, 1043, 1044, 1045, 1046].map((n) => `ORD-${year}-${n}`));
});
