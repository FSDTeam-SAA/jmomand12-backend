import { Types } from 'mongoose';

export type AuctionStatus =
  | 'upcoming'
  | 'active'
  | 'ended'
  | 'payment_pending'
  | 'payment_failed'
  | 'sold'
  | 'unsold'
  | 'cancelled';

export interface IPickUpSchedule {
  startDate: Date;
  endDate: Date;
  dailyStartTime: string;
  dailyEndTime: string;
  durationInDays: number;
}

export interface IAuction {
  auctionId: string;
  products: Types.ObjectId[];
  title: string;
  description?: string;
  startsAt: Date;
  endsAt: Date;
  durationInDays: number;
  status: AuctionStatus;
  pickupSchedule?: IPickUpSchedule;
  buyerPremiumEnabled: boolean;
  buyerPremiumAmount: number;
  // Buyer's premium % locked in when the auction was published. Missing on older auctions.
  buyerPremiumRate?: number;
  cancelReason?: string;
  cancelledAt?: Date;
  winner?: Types.ObjectId;
}

export interface IDayAvailability {
  day: string;
  date: string;
  auctionCount: number;
}
