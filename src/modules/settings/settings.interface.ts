export interface ISettings {
  key: 'platform';
  pickupGraceDays: number;
  storageFeePerDay: number;
  forfeitureDays: number;
  pickupInstructions?: string;
  stateTaxRate: number;
  stateTaxState?: string;
  stateTaxLabel?: string;
  // true once an admin has explicitly saved a tax rate (so 0% is a real choice)
  stateTaxConfigured?: boolean;
  // % of the paid item total charged when a customer picks a date outside the pickup window
  latePickupFeePercent?: number;
  // Buyer's premium % snapshotted onto newly published auctions (0 at launch)
  buyerPremiumPercent?: number;
  pickupDays?: number[];
  pickupSlotMinutes?: number;
  pickupClosedDates?: string[];
  // Buy Now orders: days to collect after payment, and daily pickup hours ('HH:mm')
  buyNowPickupDays?: number;
  buyNowPickupStartTime?: string;
  buyNowPickupEndTime?: string;
}
