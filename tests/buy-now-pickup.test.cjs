const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadTs, query } = require('./helpers/load-ts.cjs');

const { buyNowPickupOptions } = loadTs('src/utils/pickupDays.ts');

// Paid Wed Dec 30 2026, 10am in New York.
const paidAt = new Date('2026-12-30T15:00:00Z');
const now = new Date('2026-12-30T16:00:00Z');

test('Buy Now pickup offers every pickup day in the 10 days after payment', () => {
  const options = buyNowPickupOptions({ paidAt, now });
  assert.deepEqual(options.regularDates, ['2027-01-02', '2027-01-03', '2027-01-09']);
  assert.deepEqual(options.lateDates, []);
  assert.equal(options.deadline, '2027-01-09');
  assert.equal(options.timesFor('2027-01-02')[0], '08:00');
  assert.equal(options.timesFor('2027-01-02').at(-1), '14:00');
});

test('Buy Now pickup follows the admin settings', () => {
  const options = buyNowPickupOptions({
    paidAt, now,
    settings: { buyNowPickupDays: 5, buyNowPickupStartTime: '12:00', buyNowPickupEndTime: '13:00', pickupDays: [5, 6, 0], pickupSlotMinutes: 30, pickupClosedDates: ['2027-01-01'] },
  });
  assert.deepEqual(options.regularDates, ['2027-01-02', '2027-01-03']);
  assert.deepEqual(options.timesFor('2027-01-02'), ['12:00', '12:30']);
});

test('nothing is offered once the 10 days have passed', () => {
  assert.deepEqual(buyNowPickupOptions({ paidAt, now: new Date('2027-01-10T15:00:00Z') }).regularDates, []);
});

function buildWorld({ order = {}, request } = {}) {
  const mails = [];
  const recent = new Date(Date.now() - 3600e3);
  const orderDoc = { _id: 'o1', customer: 'u', status: 'paid', paidAt: recent, orderNumber: 'ORD-1', ...order };
  const makeDoc = (data) => Object.assign(data, { set(v) { Object.assign(this, v); }, async save() {} });
  let doc = request ? makeDoc({ _id: 'r1', userId: 'u', orderId: 'o1', feeStatus: 'none', feeAmount: 0, ...request }) : null;
  const populated = () => ({
    ...doc,
    userId: { email: 'ann@example.com', firstName: 'Ann' },
    orderId: { orderNumber: 'ORD-1', items: [{ quantity: 2, product: { title: 'Lamp', inventoryId: 'INV-8' } }] },
  });
  const service = loadTs('src/modules/pickupSchedule/pickupSchedule.service.ts', {
    '../../errors/AppError': loadTs('src/errors/AppError.ts'),
    '../../utils/pickupDays': loadTs('src/utils/pickupDays.ts'),
    '../../utils/sendEmail': async (mail) => { mails.push(mail); },
    '../order/order.model': {
      findOne: async (f) => (f._id === orderDoc._id && (!f.customer || f.customer === orderDoc.customer) ? orderDoc : null),
      findById: async () => orderDoc,
      updateOne: async (f, u) => { if (!orderDoc.pickedUpAt) Object.assign(orderDoc, u.$set); },
    },
    '../AuctionProduct/AuctionProduct.model': { findByIdAndUpdate: async () => assert.fail('no auction lot for an order') },
    '../auction/auction.model': { findById: async () => assert.fail('no auction for an order') },
    '../settings/settings.model': { findOne: () => query(null) },
    './pickupSchedule.model': {
      findOne: async () => doc,
      findById: () => Object.assign(query(doc), { populate() { return query(populated()); } }),
      create: async (data) => (doc = makeDoc({ _id: 'r1', ...data })),
    },
  }).default;
  return { service, mails, orderDoc, request: () => doc };
}

const firstSlot = async (service) => {
  const o = await service.getPickupOptions({ orderId: 'o1', userId: 'u' });
  return { userId: 'u', orderId: 'o1', pickupDate: o.regularDates[0], pickupTime: o.times[o.regularDates[0]][0] };
};

test('a customer can request pickup for a paid Buy Now order, without a fee', async () => {
  const { service } = buildWorld();
  const booked = await service.requestForPickupSchedule(await firstSlot(service));
  assert.equal(booked.status, 'requested');
  assert.equal(booked.orderId, 'o1');
  assert.ok(!booked.feeAmount);
});

test('another customer cannot see dates for or book the order', async () => {
  const { service } = buildWorld();
  const slot = await firstSlot(service);
  await assert.rejects(service.getPickupOptions({ orderId: 'o1', userId: 'x' }), /Order not found/);
  await assert.rejects(service.requestForPickupSchedule({ ...slot, userId: 'x' }), /Order not found/);
});

test('unpaid, collected, expired and already requested orders cannot be booked', async () => {
  const slot = await firstSlot(buildWorld().service);
  const attempt = (world) => buildWorld(world).service.requestForPickupSchedule(slot);
  await assert.rejects(attempt({ order: { status: 'pending' } }), /complete payment/);
  await assert.rejects(attempt({ order: { pickedUpAt: new Date() } }), /already been picked up/);
  await assert.rejects(attempt({ order: { paidAt: new Date(Date.now() - 30 * 864e5) } }), /offered pickup dates/);
  await assert.rejects(attempt({ request: { status: 'requested' } }), /already exists/);
});

test('a declined request can be sent again with a new time', async () => {
  const { service } = buildWorld({ request: { status: 'rejected' } });
  assert.equal((await service.requestForPickupSchedule(await firstSlot(service))).status, 'requested');
});

test('approving emails the customer; completing marks the order as picked up', async () => {
  const { service, mails, orderDoc } = buildWorld({ request: { status: 'requested', pickupDate: '2098-01-04', pickupTime: '11:00' } });
  await service.updatePickupScheduleStatus('r1', 'approved');
  assert.match(mails[0].subject, /confirmed/);
  assert.match(mails[0].html, /Lamp x 2 \(INV-8\)/);
  assert.equal(orderDoc.pickedUpAt, undefined);
  await service.updatePickupScheduleStatus('r1', 'completed');
  assert.ok(orderDoc.pickedUpAt);
  await assert.rejects(service.updatePickupScheduleStatus('r1', 'approved'), /already been picked up/);
});

test('admin can reschedule a Buy Now pickup past the deadline without a fee', async () => {
  const { service, mails, request } = buildWorld({ request: { status: 'requested' } });
  await service.reschedulePickup('r1', '2098-02-01', '12:00');
  assert.equal(request().status, 'approved');
  assert.equal(request().feeAmount, 0);
  assert.match(mails[0].subject, /rescheduled/);
});
