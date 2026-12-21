const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadTs } = require('./helpers/load-ts.cjs');

const invoiceUtils = loadTs('src/modules/invoice/invoice.utils.ts');
const { calculateBuyNowCharges } = loadTs('src/modules/order/order.pricing.ts', {
  '../invoice/invoice.utils': invoiceUtils,
});

test('default sales tax rate is 6%', () => {
  assert.equal(invoiceUtils.AUCTION_FEE_RATES.VIRGINIA_SALES_TAX_RATE, 6);
});

test('Buy Now order gets 6% tax on the subtotal and no card fee or buyer premium', () => {
  const charges = calculateBuyNowCharges([{ price: 100, quantity: 1 }], null);
  assert.equal(charges.subtotal, 100);
  assert.equal(charges.stateTaxRate, 6);
  assert.equal(charges.salesTaxAmount, 6);
  assert.equal(charges.totalAmount, 106);
});

test('the admin-saved tax rate is used, including 0%', () => {
  const seven = calculateBuyNowCharges([{ price: 100, quantity: 2 }], {
    stateTaxRate: 7, stateTaxConfigured: true, stateTaxLabel: 'Sales Tax',
  });
  assert.equal(seven.salesTaxAmount, 14);
  assert.equal(seven.totalAmount, 214);
  assert.equal(seven.stateTaxLabel, 'Sales Tax');

  const zero = calculateBuyNowCharges([{ price: 100, quantity: 1 }], {
    stateTaxRate: 0, stateTaxConfigured: true,
  });
  assert.equal(zero.salesTaxAmount, 0);
  assert.equal(zero.totalAmount, 100);
});

test('multiple items and cents round to the cent and total equals subtotal + tax', () => {
  const charges = calculateBuyNowCharges(
    [{ price: 33.33, quantity: 3 }, { price: 19.99, quantity: 1 }],
    null,
  );
  assert.equal(charges.subtotal, 119.98);
  assert.equal(charges.salesTaxAmount, 7.2);
  assert.equal(charges.totalAmount, 127.18);
});

test('auction invoices use the same shared tax resolution', () => {
  const charges = invoiceUtils.calculateAuctionInvoiceCharges({ winningBid: 100, buyerPremiumRate: 0 });
  assert.equal(charges.stateTaxRate, 6);
  assert.equal(charges.salesTaxAmount, 6);
});
