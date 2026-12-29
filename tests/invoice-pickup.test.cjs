const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadTs, query } = require('./helpers/load-ts.cjs');

test('a customer invoice carries its pickup appointment', async () => {
  const invoice = { auction: { _id: 'a' }, product: { _id: 'p' }, toJSON() { return { auction: this.auction, product: this.product }; } };
  const other = { product: { _id: 'x' } };
  const service = loadTs('src/modules/invoice/invoice.service.ts', {
    '../../errors/AppError': loadTs('src/errors/AppError.ts'),
    './invoice.model': { find: () => query([invoice, other]) },
    '../user/user.model': { User: { findOne: async () => ({ _id: 'u' }) } },
    '../AuctionProduct/AuctionProduct.model': { find: () => query([{ _id: 'lot', auctionId: 'a', productId: 'p' }]) },
    '../pickupSchedule/pickupSchedule.model': { find: async () => [{ auctionProductId: 'lot', pickupDate: '2098-01-04', pickupTime: '11:00', status: 'approved' }] },
  }).default;

  const [first, second] = await service.getMyInvoices('ann@example.com');
  assert.deepEqual(first.pickupAppointment, { date: '2098-01-04', time: '11:00', status: 'approved' });
  assert.equal(second, other);
});
