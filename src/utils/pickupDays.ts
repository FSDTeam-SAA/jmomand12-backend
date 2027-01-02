// Pickup calendar rules. Dates are 'YYYY-MM-DD' calendar days in the warehouse's time zone.
export const WAREHOUSE_TZ = 'America/New_York';
export const DEFAULT_PICKUP_DAYS = [6, 0]; // Saturday, Sunday
export const DEFAULT_SLOT_MINUTES = 60;

const zoned = (date: Date) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: WAREHOUSE_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)!.value;
  return {
    day: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
};

export const todayInWarehouse = (now = new Date()) => zoned(now).day;

// A 'YYYY-MM-DD' day and 'HH:mm' time on the warehouse clock, as an exact moment.
export const warehouseTimeToDate = (day: string, time: string) => {
  const target = Date.parse(`${day}T${time}:00Z`);
  if (Number.isNaN(target)) return new Date(NaN);
  let moment = target;
  // The second pass corrects the offset when the clocks change that day.
  for (let i = 0; i < 2; i += 1) {
    const clock = zoned(new Date(moment));
    moment += target - (Date.parse(`${clock.day}T00:00:00Z`) + clock.minutes * 60_000);
  }
  return new Date(moment);
};

export const addDays = (day: string, count: number) => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
};

// 'YYYY-MM-DD' as "Saturday, January 2, 2027"
export const formatDay = (day: string) =>
  new Date(`${day.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });

const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();

const toMinutes = (time: string) => {
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
};

const toTime = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

// Time slots of one day; slots that already started today are left out.
const slotsBetween = (
  start: string,
  end: string,
  slotMinutes: number,
  current: { day: string; minutes: number },
) => {
  const step = slotMinutes > 0 ? slotMinutes : DEFAULT_SLOT_MINUTES;
  const slots: string[] = [];
  for (let m = toMinutes(start); m < toMinutes(end); m += step) slots.push(toTime(m));
  return (date: string) =>
    date === current.day ? slots.filter((slot) => toMinutes(slot) > current.minutes) : slots;
};

// Regular pickup: the first run of pickup days after the auction closes (the upcoming
// weekend). Late pickup: the seven days after it, with the hold fee. After that the item
// is no longer held.
export const pickupOptions = ({
  closedAt,
  dailyStartTime,
  dailyEndTime,
  pickupDays = DEFAULT_PICKUP_DAYS,
  slotMinutes = DEFAULT_SLOT_MINUTES,
  closedDates = [],
  now = new Date(),
}: {
  closedAt: Date;
  dailyStartTime: string;
  dailyEndTime: string;
  pickupDays?: number[];
  slotMinutes?: number;
  closedDates?: string[];
  now?: Date;
}) => {
  const days = pickupDays.length ? pickupDays : DEFAULT_PICKUP_DAYS;
  const closed = new Set(closedDates);
  const current = zoned(now);

  let day = addDays(zoned(closedAt).day, 1);
  let block: string[] = [];
  // Bounded so a long list of closed dates cannot loop forever.
  for (let i = 0; i < 120; i += 1, day = addDays(day, 1)) {
    if (days.includes(weekday(day)) && block.length < days.length) {
      block.push(day);
      continue;
    }
    if (!block.length) continue;
    if (block.some((d) => !closed.has(d))) break;
    block = [];
  }

  const deadline = addDays(block[block.length - 1], 7);
  const week = Array.from({ length: 7 }, (_, i) => addDays(block[block.length - 1], i + 1));

  const timesFor = slotsBetween(dailyStartTime, dailyEndTime, slotMinutes, current);

  const offered = (date: string) =>
    date >= current.day && !closed.has(date) && timesFor(date).length > 0;

  return {
    regularDates: block.filter(offered),
    lateDates: week.filter(offered),
    deadline,
    timesFor,
  };
};

export const DEFAULT_BUY_NOW_PICKUP_DAYS = 10;
export const DEFAULT_BUY_NOW_START = '08:00';
export const DEFAULT_BUY_NOW_END = '15:00';

export const buyNowDeadline = (paidAt: Date, holdDays = DEFAULT_BUY_NOW_PICKUP_DAYS) =>
  addDays(zoned(paidAt).day, holdDays);

// Buy Now pickup: every pickup day until the deadline, with no late fee.
export const buyNowPickupOptions = ({
  paidAt,
  settings,
  now = new Date(),
}: {
  paidAt: Date;
  settings?: {
    pickupDays?: number[];
    pickupSlotMinutes?: number;
    pickupClosedDates?: string[];
    buyNowPickupDays?: number;
    buyNowPickupStartTime?: string;
    buyNowPickupEndTime?: string;
  } | null;
  now?: Date;
}) => {
  const days = settings?.pickupDays?.length ? settings.pickupDays : DEFAULT_PICKUP_DAYS;
  const closed = new Set(settings?.pickupClosedDates ?? []);
  const current = zoned(now);
  const deadline = buyNowDeadline(paidAt, settings?.buyNowPickupDays);
  const timesFor = slotsBetween(
    settings?.buyNowPickupStartTime ?? DEFAULT_BUY_NOW_START,
    settings?.buyNowPickupEndTime ?? DEFAULT_BUY_NOW_END,
    settings?.pickupSlotMinutes ?? DEFAULT_SLOT_MINUTES,
    current,
  );

  const regularDates: string[] = [];
  for (let day = current.day; day <= deadline; day = addDays(day, 1)) {
    if (days.includes(weekday(day)) && !closed.has(day) && timesFor(day).length) regularDates.push(day);
  }
  return { regularDates, lateDates: [] as string[], deadline, timesFor };
};
