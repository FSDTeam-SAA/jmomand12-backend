const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test } = require('node:test');
const { Types } = require('mongoose');
const { loadTs, query } = require('./helpers/load-ts.cjs');

const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const same = (a, b) => String(a) === String(b);

function matches(doc, filter) {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$or') return cond.some((part) => matches(doc, part));
    if (cond && cond.$in) {
      const values = [].concat(doc[key]);
      return values.some((value) => cond.$in.some((c) => same(c, value)));
    }
    if (cond === null) return doc[key] === undefined || doc[key] === null;
    return [].concat(doc[key]).some((value) => same(value, cond));
  });
}

function model(docs) {
  const find = (filter) => docs.find((doc) => matches(doc, filter)) || null;
  const write = (doc, update) => Object.assign(doc, update.$set || update);
  return {
    docs,
    findOne: (filter) => query(find(filter)),
    exists: async (filter) => find(filter),
    findOneAndUpdate: async (filter, update) => {
      const doc = find(filter);
      return doc ? write(doc, update) : null;
    },
    updateOne: async (filter, update) => {
      const doc = find(filter);
      if (doc) write(doc, update);
    },
    updateMany: async (filter, update) => {
      docs.filter((doc) => matches(doc, filter)).forEach((doc) => write(doc, update));
    },
  };
}

const TOKEN = 'ab12'.repeat(16);

function buildWorld({ invoice = {}, order = {}, lot = {}, requests = [], appointments = [] } = {}) {
  const customer = { _id: new Types.ObjectId(), firstName: 'Ann', lastName: 'Buyer', email: 'ann@example.com', phone: '555' };
  const admin = { _id: new Types.ObjectId(), email: 'admin@example.com' };
  const chair = { _id: new Types.ObjectId(), title: 'Chair', inventoryId: 'INV-7', inventoryStatus: 'payment_completed' };
  const lamp = { _id: new Types.ObjectId(), title: 'Lamp', inventoryId: 'INV-8' };
  const auctionId = new Types.ObjectId();

  const auctionLot = { _id: new Types.ObjectId(), auctionId, productId: chair._id, pickupStatus: 'pending', ...lot };
  const Invoice = model([{
    _id: new Types.ObjectId(), invoiceNumber: 'INV-2026-1001', auction: auctionId, product: chair, customer,
    inventoryId: 'INV-7', status: 'paid', pickupCode: 'AAAA1111', pickupTokenHash: sha(TOKEN), ...invoice,
  }]);
  const Order = model([{
    _id: new Types.ObjectId(), orderNumber: 'ORD-2026-1001', customer, status: 'paid',
    items: [{ product: chair, quantity: 1 }, { product: lamp, quantity: 2 }],
    pickupCode: 'BBBB2222', pickupTokenHash: sha('cd34'), ...order,
  }]);
  const AuctionProduct = model([auctionLot]);
  const Product = model([chair]);
  const PickupSchedule = model(requests.map((r) => ({ auctionProductId: auctionLot._id, ...r })));
  const PickupAppointment = model(appointments.map((a) => ({ invoices: [Invoice.docs[0]._id], ...a })));

  const service = loadTs('src/modules/invoice/handover.service.ts', {
    '../../errors/AppError': loadTs('src/errors/AppError.ts'),
    './invoice.model': Invoice,
    '../order/order.model': Order,
    '../AuctionProduct/AuctionProduct.model': AuctionProduct,
    '../product/product.model': Product,
    '../pickupSchedule/pickupSchedule.model': PickupSchedule,
    '../pickup/pickup.model': { PickupAppointment },
    '../user/user.model': { User: model([admin]) },
  }).default;

  return { service, Invoice, Order, AuctionProduct, Product, PickupSchedule, admin, auctionLot, chair };
}

test('a typed pickup code finds a paid auction purchase and says it can be handed over', async () => {
  const w = buildWorld();
  const view = await w.service.lookupPickup(' aaaa1111 ');
  assert.equal(view.type, 'auction');
  assert.equal(view.reference, 'INV-2026-1001');
  assert.equal(view.canHandOver, true);
  assert.deepEqual(view.items, [{ title: 'Chair', inventoryId: 'INV-7', quantity: 1 }]);
  assert.equal(view.customer.name, 'Ann Buyer');
  assert.equal(view.lateFeeDue, 0);
  assert.equal('pickupTokenHash' in view, false);
});

test('a scanned QR code (the whole web address) finds the same purchase', async () => {
  const w = buildWorld();
  const scanned = `https://shop.test/pickup/verify?token=${TOKEN}`;
  assert.equal((await w.service.lookupPickup(scanned)).reference, 'INV-2026-1001');
  // a scanner with caps lock on
  assert.equal((await w.service.lookupPickup(scanned.toUpperCase())).reference, 'INV-2026-1001');
});

test('a Buy Now pickup code finds the order with every item', async () => {
  const w = buildWorld();
  const view = await w.service.lookupPickup('BBBB2222');
  assert.equal(view.type, 'buy_now');
  assert.equal(view.reference, 'ORD-2026-1001');
  assert.equal(view.canHandOver, true);
  assert.deepEqual(view.items.map((i) => [i.inventoryId, i.quantity]), [['INV-7', 1], ['INV-8', 2]]);
});

test('unknown and empty codes are rejected', async () => {
  const w = buildWorld();
  await assert.rejects(w.service.lookupPickup('ZZZZ0000'), { statusCode: 404 });
  await assert.rejects(w.service.lookupPickup('   '), { statusCode: 400 });
  await assert.rejects(w.service.lookupPickup(undefined), { statusCode: 400 });
});

for (const status of ['payment_failed', 'payment_pending', 'void']) {
  test(`an auction invoice that is ${status} cannot be handed over`, async () => {
    const w = buildWorld({ invoice: { status } });
    const view = await w.service.lookupPickup('AAAA1111');
    assert.equal(view.canHandOver, false);
    assert.match(view.reason, /not paid/i);
    await assert.rejects(w.service.confirmPickup('AAAA1111', w.admin.email), { statusCode: 409 });
    assert.equal(w.Invoice.docs[0].pickedUpAt, undefined);
    assert.equal(w.auctionLot.pickupStatus, 'pending');
  });
}

for (const status of ['pending', 'cancelled', 'failed', 'refunded']) {
  test(`a Buy Now order that is ${status} cannot be handed over`, async () => {
    const w = buildWorld({ order: { status } });
    assert.equal((await w.service.lookupPickup('BBBB2222')).canHandOver, false);
    await assert.rejects(w.service.confirmPickup('BBBB2222', w.admin.email), { statusCode: 409 });
    assert.equal(w.Order.docs[0].pickedUpAt, undefined);
  });
}

test('confirming an auction pickup records it on the invoice, lot, item and pickup request', async () => {
  const w = buildWorld({ requests: [{ status: 'approved', feeStatus: 'none' }] });
  const view = await w.service.confirmPickup('AAAA1111', w.admin.email);
  assert.ok(view.pickedUpAt instanceof Date);
  assert.equal(view.canHandOver, false);
  assert.equal(String(w.Invoice.docs[0].pickedUpBy), String(w.admin._id));
  assert.equal(w.auctionLot.pickupStatus, 'completed');
  assert.equal(w.chair.inventoryStatus, 'completed');
  assert.equal(w.PickupSchedule.docs[0].status, 'completed');
});

test('a second hand-over of the same purchase is refused', async () => {
  const w = buildWorld();
  await w.service.confirmPickup('BBBB2222', w.admin.email);
  const again = await w.service.lookupPickup('BBBB2222');
  assert.equal(again.canHandOver, false);
  assert.match(again.reason, /already picked up/i);
  await assert.rejects(w.service.confirmPickup('BBBB2222', w.admin.email), { statusCode: 409 });
});

test('two staff confirming at the same moment: only one succeeds', async () => {
  const w = buildWorld();
  const results = await Promise.allSettled([
    w.service.confirmPickup('AAAA1111', w.admin.email),
    w.service.confirmPickup('AAAA1111', w.admin.email),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
});

test('a purchase completed from the pickup screens counts as already picked up', async () => {
  const viaRequest = buildWorld({ lot: { pickupStatus: 'completed' } });
  assert.equal((await viaRequest.service.lookupPickup('AAAA1111')).canHandOver, false);
  const viaAppointment = buildWorld({ appointments: [{ status: 'completed' }] });
  assert.equal((await viaAppointment.service.lookupPickup('AAAA1111')).canHandOver, false);
});

test('an uncollected late fee is shown to staff', async () => {
  const w = buildWorld({ requests: [{ status: 'approved', feeStatus: 'due', feeAmount: 10 }] });
  assert.equal((await w.service.lookupPickup('AAAA1111')).lateFeeDue, 10);
});

test('a customer cannot request pickup for an item that was already handed over', async () => {
  const lot = { _id: 'lot1', paymentStatus: 'paid', pickupStatus: 'completed' };
  const service = loadTs('src/modules/pickupSchedule/pickupSchedule.service.ts', {
    '../../errors/AppError': loadTs('src/errors/AppError.ts'),
    '../auction/auction.model': { findById: async () => ({ pickupSchedule: { endDate: '2099-01-01', dailyStartTime: '09:00', dailyEndTime: '17:00' } }) },
    '../AuctionProduct/AuctionProduct.model': { find: async () => [lot] },
    './pickupSchedule.model': { find: async () => [] },
  }).default;
  await assert.rejects(
    service.requestForPickupSchedule({ userId: 'u', auctionId: 'a', pickupDate: '2098-01-01', pickupTime: '10:00' }),
    { statusCode: 409, message: /already been picked up/ },
  );
});

test('confirming a Buy Now pickup by code completes its pickup request', async () => {
  const world = buildWorld();
  world.PickupSchedule.docs.push({ orderId: world.Order.docs[0]._id, status: 'approved' });
  await world.service.confirmPickup('BBBB2222', world.admin.email);
  assert.ok(world.Order.docs[0].pickedUpAt);
  assert.equal(world.PickupSchedule.docs[0].status, 'completed');
});
