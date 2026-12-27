import { Types } from 'mongoose';

export type OrderStatus = 'pending' | 'paid' | 'failed' | 'cancelled' | 'refunded';

export interface IOrderItem {
  product: Types.ObjectId;
  quantity: number;
  price: number;
}

export interface IOrder {
  orderNumber: string;
  customer: Types.ObjectId;
  items: IOrderItem[];
  // Price breakdown snapshotted at checkout (absent on orders placed before sales tax was added)
  subtotal?: number;
  salesTaxAmount?: number;
  stateTaxRate?: number;
  stateTaxLabel?: string;
  totalAmount: number;
  status: OrderStatus;
  // Last-unit protection: stock is held for this order until it is paid, cancelled or expires.
  reservationActive?: boolean;
  reservationExpiresAt?: Date;
  refundId?: string;
  stripeSessionId?: string;
  stripePaymentIntentId?: string;
  paidAt?: Date;
  pickupCode: string;
  pickupTokenHash: string;
  pickupQrDataUrl?: string;
  // Set when staff confirm the hand-over at the warehouse
  pickedUpAt?: Date;
  pickedUpBy?: Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
}
