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

const addDays = (day: string, count: number) => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
};

const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();

const toMinutes = (time: string) => {
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
};

const toTime = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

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

  const step = slotMinutes > 0 ? slotMinutes : DEFAULT_SLOT_MINUTES;
  const slots: string[] = [];
  for (let m = toMinutes(dailyStartTime); m < toMinutes(dailyEndTime); m += step) slots.push(toTime(m));

  const timesFor = (date: string) =>
    date === current.day ? slots.filter((slot) => toMinutes(slot) > current.minutes) : slots;

  const offered = (date: string) =>
    date >= current.day && !closed.has(date) && timesFor(date).length > 0;

  return {
    regularDates: block.filter(offered),
    lateDates: week.filter(offered),
    deadline,
    timesFor,
  };
};
