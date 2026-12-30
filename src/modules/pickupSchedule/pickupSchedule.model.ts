import mongoose, { Schema, Types } from 'mongoose';

const requiredForAuction = function (this: any) {
  return !this.orderId;
};

const PickupScheduleSchema = new Schema(
  {
    userId: {
      type: Types.ObjectId,
      ref: 'User',
      required: true,
    },
    // Set for a Buy Now order; auction pickups use the two auction fields instead.
    orderId: {
      type: Types.ObjectId,
      ref: 'Order',
    },
    auctionId: {
      type: Types.ObjectId,
      ref: 'Auction',
      required: requiredForAuction,
    },
    auctionProductId: {
      type: Types.ObjectId,
      ref: 'AuctionProduct',
      required: requiredForAuction,
    },
    status: {
      type: String,
      enum: ['requested', 'approved', 'rejected', 'not_requested', 'completed', 'cancelled'],
      default: 'not_requested',
    },
    pickupDate: {
      type: String,
      required: true,
    },
    pickupTime: {
      type: String,
      required: true,
    },
    // Customer chose a date/time outside the auction's pickup window
    isAlternativeDate: {
      type: Boolean,
      default: false,
    },
    feePercent: {
      type: Number,
      default: 0,
    },
    feeAmount: {
      type: Number,
      default: 0,
    },
    feeStatus: {
      type: String,
      enum: ['none', 'proposed', 'due', 'collected', 'waived'],
      default: 'none',
    },
  },
  { timestamps: true, versionKey: false },
);

// One request per Buy Now order, even if the customer submits twice at once.
PickupScheduleSchema.index(
  { orderId: 1 },
  { unique: true, partialFilterExpression: { orderId: { $exists: true } } },
);

const PickupSchedule = mongoose.model('PickupSchedule', PickupScheduleSchema);
export default PickupSchedule;
