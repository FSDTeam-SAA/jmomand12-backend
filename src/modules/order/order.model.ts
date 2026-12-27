import { Schema, model } from 'mongoose';
import { IOrder, IOrderItem } from './order.interface';

const orderItemSchema = new Schema<IOrderItem>(
  {
    product: {
      type: Schema.Types.ObjectId,
      ref: 'Product',
      required: true,
    },
    quantity: {
      type: Number,
      required: true,
      min: 1,
    },
    price: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { _id: false }
);

const orderSchema = new Schema<IOrder>(
  {
    orderNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    customer: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    items: {
      type: [orderItemSchema],
      required: true,
      validate: {
        validator: (items: any[]) => items && items.length > 0,
        message: 'Order must contain at least one item',
      },
    },
    subtotal: { type: Number, min: 0 },
    salesTaxAmount: { type: Number, min: 0 },
    stateTaxRate: { type: Number, min: 0 },
    stateTaxLabel: { type: String, trim: true },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    status: {
      type: String,
      enum: ['pending', 'paid', 'failed', 'cancelled', 'refunded'],
      default: 'pending',
      index: true,
    },
    reservationActive: { type: Boolean, default: false },
    reservationExpiresAt: Date,
    refundId: String,
    stripeSessionId: String,
    stripePaymentIntentId: String,
    paidAt: Date,
    pickupCode: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    pickupTokenHash: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    pickupQrDataUrl: String,
    pickedUpAt: Date,
    pickedUpBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

orderSchema.index({ status: 1, reservationActive: 1, reservationExpiresAt: 1 });

const Order = model<IOrder>('Order', orderSchema);
export default Order;
