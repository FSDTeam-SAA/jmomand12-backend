import { Model } from 'mongoose';
import Counter from '../modules/counter/counter.model';

// Yearly document numbers such as ORD-2026-1001. The counter is incremented atomically,
// so simultaneous checkouts or auction closings can never be given the same number.
// The first time it is used it continues from the highest number already stored.
export const nextYearlyNumber = async (
  prefix: string,
  model: Model<any>,
  field: string,
): Promise<string> => {
  const base = `${prefix}-${new Date().getFullYear()}-`;
  const counterId = `${field}-${base}`;

  let counter = await Counter.findOneAndUpdate(
    { _id: counterId },
    { $inc: { seq: 1 } },
    { new: true },
  );

  if (!counter) {
    const latest: any = await model
      .findOne({ [field]: { $regex: `^${base}\\d+$` } })
      .sort({ [field]: -1 })
      .collation({ locale: 'en', numericOrdering: true })
      .select(field)
      .lean();
    const highest = latest ? Number(String(latest[field]).slice(base.length)) : 1000;

    await Counter.updateOne({ _id: counterId }, { $max: { seq: highest } }, { upsert: true });
    counter = await Counter.findOneAndUpdate(
      { _id: counterId },
      { $inc: { seq: 1 } },
      { new: true, upsert: true },
    );
  }

  return `${base}${String(counter!.seq).padStart(4, '0')}`;
};
