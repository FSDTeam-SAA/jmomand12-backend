const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadTs, query } = require('./helpers/load-ts.cjs');

// The auction closes Wed Jan 1 2098: regular pickup Jan 4-5, late pickup Jan 6-12.
function buildWorld({ request, emailFails = false } = {}) {
  const mails = [];
  const user = { _id: 'u', email: 'ann@example.com', firstName: 'Ann' };
  const lot = { _id: 'lot1', productId: 'p1', paymentStatus: 'paid', pickupStatus: 'pending', highestBid: { amount: 200 } };
  const saved = [];
  const makeDoc = (data) => Object.assign(data, {
    set(values) { Object.assign(this, values); },
    async save() { saved.push({ ...this }); },
  });
  const doc = request ? makeDoc({ _id: 'r1', userId: 'u', auctionProductId: 'lot1', auctionId: 'a', feeStatus: 'none', feeAmount: 0, ...request }) : null;
  const populated = () => doc && { ...doc, userId: user, auctionProductId: { productId: { title: 'Desk', inventoryId: 'INV-1' } } };

  const PickupSchedule = {
    find: async () => (doc ? [doc] : []),
    findOne: () => query(null),
    findById: () => Object.assign(query(doc), { populate() { return query(populated()); } }),
    create: async (data) => data,
  };

  const service = loadTs('src/modules/pickupSchedule/pickupSchedule.service.ts', {
    '../../errors/AppError': loadTs('src/errors/AppError.ts'),
    '../../utils/pickupDays': loadTs('src/utils/pickupDays.ts'),
    '../../utils/sendEmail': async (mail) => {
      if (emailFails) throw new Error('smtp down');
      mails.push(mail);
    },
    '../auction/auction.model': {
      findById: async () => ({ endsAt: new Date('2098-01-01T17:00:00Z'), pickupSchedule: { dailyStartTime: '10:00', dailyEndTime: '16:00' } }),
    },
    '../AuctionProduct/AuctionProduct.model': { find: async () => [lot], findByIdAndUpdate: async (_id, u) => Object.assign(lot, u) },
    '../product/product.model': { updateOne: async () => {} },
    '../settings/settings.model': { findOne: () => query(null) },
    './pickupSchedule.model': PickupSchedule,
  }).default;

  const book = (pickupDate, pickupTime = '11:00') =>
    service.requestForPickupSchedule({ userId: 'u', auctionId: 'a', pickupDate, pickupTime });
  return { service, book, mails, doc, lot };
}

test('options list the weekend, the late week and the hourly slots', async () => {
  const options = await buildWorld().service.getPickupOptions('a');
  assert.deepEqual(options.regularDates, ['2098-01-04', '2098-01-05']);
  assert.equal(options.deadline, '2098-01-12');
  assert.deepEqual(options.times['2098-01-04'].slice(0, 2), ['10:00', '11:00']);
});

test('booking the weekend carries no fee', async () => {
  const booked = await buildWorld().book('2098-01-04');
  assert.equal(booked.status, 'requested');
  assert.equal(booked.feeAmount, 0);
});

test('booking in the week after proposes the 10% fee', async () => {
  const booked = await buildWorld().book('2098-01-07');
  assert.equal(booked.feeAmount, 20);
  assert.equal(booked.feeStatus, 'proposed');
});

test('weekdays before the weekend and dates past the deadline are refused', async () => {
  await assert.rejects(buildWorld().book('2098-01-02'), { statusCode: 400 });
  await assert.rejects(buildWorld().book('2098-01-13'), { statusCode: 400 });
});

test('only listed time slots can be booked', async () => {
  await assert.rejects(buildWorld().book('2098-01-04', '10:15'), { statusCode: 400, message: /time/i });
});

test('approving emails the customer the date and time', async () => {
  const w = buildWorld({ request: { status: 'requested', pickupDate: '2098-01-04', pickupTime: '11:00' } });
  await w.service.updatePickupScheduleStatus('r1', 'approved');
  assert.equal(w.mails.length, 1);
  assert.equal(w.mails[0].to, 'ann@example.com');
  assert.match(w.mails[0].subject, /confirmed/i);
  assert.match(w.mails[0].html, /January 4, 2098/);
  assert.match(w.mails[0].html, /11:00 AM/);
});

test('saving the same status again sends no second email', async () => {
  const w = buildWorld({ request: { status: 'approved', pickupDate: '2098-01-04', pickupTime: '11:00' } });
  await w.service.updatePickupScheduleStatus('r1', 'approved');
  assert.equal(w.mails.length, 0);
});

test('a mail failure does not undo the approval', async () => {
  const w = buildWorld({ emailFails: true, request: { status: 'requested', pickupDate: '2098-01-04', pickupTime: '11:00' } });
  await w.service.updatePickupScheduleStatus('r1', 'approved');
  assert.equal(w.doc.status, 'approved');
});

test('admin reschedule confirms the new slot, adds the late fee and emails', async () => {
  const w = buildWorld({ request: { status: 'requested', pickupDate: '2098-01-04', pickupTime: '11:00' } });
  await w.service.reschedulePickup('r1', '2098-01-08', '14:30');
  assert.equal(w.doc.pickupDate, '2098-01-08');
  assert.equal(w.doc.pickupTime, '14:30');
  assert.equal(w.doc.status, 'approved');
  assert.equal(w.doc.feeStatus, 'due');
  assert.equal(w.doc.feeAmount, 20);
  assert.equal(w.lot.pickupStatus, 'scheduled');
  assert.match(w.mails[0].subject, /rescheduled/i);
});

test('a completed pickup or a past date cannot be rescheduled', async () => {
  const done = buildWorld({ request: { status: 'completed', pickupDate: '2098-01-04', pickupTime: '11:00' } });
  await assert.rejects(done.service.reschedulePickup('r1', '2098-01-05', '11:00'), { statusCode: 400 });
  const open = buildWorld({ request: { status: 'requested', pickupDate: '2098-01-04', pickupTime: '11:00' } });
  await assert.rejects(open.service.reschedulePickup('r1', '2020-01-05', '11:00'), { statusCode: 400 });
});
