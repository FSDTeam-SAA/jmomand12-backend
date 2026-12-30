import { Schema, model } from 'mongoose';
import { ISettings } from './settings.interface';

const settingsSchema = new Schema<ISettings>(
  {
    key: {
      type: String,
      enum: ['platform'],
      default: 'platform',
      unique: true,
    },
    pickupGraceDays: {
      type: Number,
      default: 7,
      min: 0,
    },
    storageFeePerDay: {
      type: Number,
      default: 0,
      min: 0,
    },
    forfeitureDays: {
      type: Number,
      default: 30,
      min: 1,
    },
    pickupInstructions: {
      type: String,
      trim: true,
    },
    stateTaxRate: {
      type: Number,
      default: 0,
      min: 0,
    },
    stateTaxState: {
      type: String,
      trim: true,
    },
    stateTaxLabel: {
      type: String,
      trim: true,
    },
    stateTaxConfigured: {
      type: Boolean,
      default: false,
    },
    latePickupFeePercent: {
      type: Number,
      default: 10,
      min: 0,
      max: 100,
    },
    // 0 = Sunday ... 6 = Saturday
    pickupDays: {
      type: [{ type: Number, min: 0, max: 6 }],
      default: [6, 0],
    },
    pickupSlotMinutes: {
      type: Number,
      default: 60,
      min: 15,
      max: 240,
    },
    // 'YYYY-MM-DD' days with no pickups (holidays)
    pickupClosedDates: {
      type: [String],
      default: [],
    },
    buyNowPickupDays: {
      type: Number,
      default: 10,
      min: 1,
      max: 90,
    },
    buyNowPickupStartTime: {
      type: String,
      default: '08:00',
      match: /^([01]\d|2[0-3]):[0-5]\d$/,
    },
    buyNowPickupEndTime: {
      type: String,
      default: '15:00',
      match: /^([01]\d|2[0-3]):[0-5]\d$/,
    },
    buyerPremiumPercent: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

const Settings = model<ISettings>('Settings', settingsSchema);
export default Settings;
