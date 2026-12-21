import { ISettings } from '../settings/settings.interface';
import { resolveStateTax, roundMoney } from '../invoice/invoice.utils';

export interface BuyNowChargeInput {
  price: number;
  quantity: number;
}

export interface BuyNowCharges {
  subtotal: number;
  stateTaxRate: number;
  stateTaxState: string;
  stateTaxLabel: string;
  salesTaxAmount: number;
  totalAmount: number;
}

// Buy Now orders: sales tax on the item subtotal using the same admin-managed tax
// settings as auction checkout. No buyer's premium and no credit card fee.
export const calculateBuyNowCharges = (
  items: BuyNowChargeInput[],
  settings?: Partial<ISettings> | null,
): BuyNowCharges => {
  const subtotal = roundMoney(
    items.reduce((sum, item) => sum + roundMoney(item.price * item.quantity), 0),
  );
  const { stateTaxRate, stateTaxState, stateTaxLabel } = resolveStateTax(settings);
  const salesTaxAmount = roundMoney(subtotal * (stateTaxRate / 100));

  return {
    subtotal,
    stateTaxRate,
    stateTaxState,
    stateTaxLabel,
    salesTaxAmount,
    totalAmount: roundMoney(subtotal + salesTaxAmount),
  };
};
