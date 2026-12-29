const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadTs } = require('./helpers/load-ts.cjs');

const { pickupOptions } = loadTs('src/utils/pickupDays.ts');

// Wed Dec 30 2026, 9pm in New York.
const closedAt = new Date('2026-12-31T02:00:00Z');
const base = { closedAt, dailyStartTime: '10:00', dailyEndTime: '13:00', now: new Date('2026-12-31T15:00:00Z') };

test('regular pickup is the upcoming Saturday and Sunday', () => {
  assert.deepEqual(pickupOptions(base).regularDates, ['2027-01-02', '2027-01-03']);
});

test('late pickup is the week after that weekend, and then the item is no longer held', () => {
  const { lateDates, deadline } = pickupOptions(base);
  assert.equal(lateDates[0], '2027-01-04');
  assert.equal(lateDates.at(-1), '2027-01-10');
  assert.equal(lateDates.length, 7);
  assert.equal(deadline, '2027-01-10');
});

test('the closing day is read in New York time, not UTC', () => {
  // Fri Jan 1 11pm in New York is already Saturday in UTC.
  const options = pickupOptions({ ...base, closedAt: new Date('2027-01-02T04:00:00Z') });
  assert.deepEqual(options.regularDates, ['2027-01-02', '2027-01-03']);
});

test('past days are not offered', () => {
  const options = pickupOptions({ ...base, now: new Date('2027-01-03T12:00:00Z') });
  assert.deepEqual(options.regularDates, ['2027-01-03']);
});

test('slots that already started today are not offered', () => {
  // Sat Jan 2, 11:30 in New York.
  const options = pickupOptions({ ...base, now: new Date('2027-01-02T16:30:00Z') });
  assert.deepEqual(options.timesFor('2027-01-02'), ['12:00']);
  assert.deepEqual(options.timesFor('2027-01-03'), ['10:00', '11:00', '12:00']);
});

test('admin settings change the pickup days, slot length and closed dates', () => {
  const options = pickupOptions({ ...base, pickupDays: [6], slotMinutes: 30, closedDates: ['2027-01-02'] });
  assert.deepEqual(options.regularDates, ['2027-01-09']);
  assert.deepEqual(options.timesFor('2027-01-09').slice(0, 2), ['10:00', '10:30']);
});
