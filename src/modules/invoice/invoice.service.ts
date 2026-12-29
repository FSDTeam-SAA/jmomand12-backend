import AuctionProduct from '../AuctionProduct/AuctionProduct.model';
import PickupSchedule from '../pickupSchedule/pickupSchedule.model';
import crypto from 'crypto';
import QRCode from 'qrcode';
import { Types } from 'mongoose';
import { StatusCodes } from 'http-status-codes';
import config from '../../config';
import AppError from '../../errors/AppError';
import sendEmail from '../../utils/sendEmail';
import { nextYearlyNumber } from '../../utils/sequence';
import { createCode128Png } from '../../utils/barcode';
import { companyName } from '../../lib/globalType';
import { User } from '../user/user.model';
import Invoice from './invoice.model';
import { AUCTION_FEE_RATES, InvoiceChargeBreakdown } from './invoice.utils';

const generateInvoiceNumber = () => nextYearlyNumber('INV', Invoice, 'invoiceNumber');

const generatePickupCode = () => crypto.randomBytes(4).toString('hex').toUpperCase();

const hashPickupToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

const createPickupQrDataUrl = async (pickupToken: string) => {
  const qrPayload = `${config.app.frontendUrl}/pickup/verify?token=${pickupToken}`;
  return QRCode.toDataURL(qrPayload, {
    margin: 1,
    width: 240,
  });
};

const escapeHtml = (value: string) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const money = (amount: number) => `$${Number(amount ?? 0).toFixed(2)}`;

// Single, professional email sent after a successful auction payment: it replaces the
// separate "you won" and "invoice" emails. Images are attached inline (cid:) because
// most mail clients block data: URLs.
const sendWinnerInvoiceEmail = async (params: {
  to: string;
  customerName: string;
  productTitle: string;
  inventoryId: string;
  invoiceNumber: string;
  charges: InvoiceChargeBreakdown;
  pickupCode: string;
  pickupQrDataUrl?: string;
}) => {
  const frontendUrl = config.app.frontendUrl.replace(/\/$/, '');
  const ordersUrl = `${frontendUrl}/dashboard/orders`;
  const logoUrl = `${frontendUrl}/logo.png`;
  const charges = params.charges;

  const attachments: { filename: string; content: Buffer; contentType: string; cid: string }[] = [];

  const qrMatch = params.pickupQrDataUrl?.match(/^data:image\/png;base64,(.+)$/);
  if (qrMatch) {
    attachments.push({
      filename: 'pickup-qr.png',
      content: Buffer.from(qrMatch[1], 'base64'),
      contentType: 'image/png',
      cid: 'pickup-qr',
    });
  }

  const barcodePng = await createCode128Png(params.inventoryId);
  if (barcodePng) {
    attachments.push({
      filename: 'item-barcode.png',
      content: barcodePng,
      contentType: 'image/png',
      cid: 'item-barcode',
    });
  }

  const hasQr = attachments.some((a) => a.cid === 'pickup-qr');
  const hasBarcode = attachments.some((a) => a.cid === 'item-barcode');

  const row = (label: string, value: string, bold = false) => `
    <tr>
      <td style="padding:8px 0;font-size:14px;color:${bold ? '#0f172a' : '#475569'};${bold ? 'font-weight:700;' : ''}">${label}</td>
      <td style="padding:8px 0;text-align:right;font-size:14px;color:#0f172a;${bold ? 'font-weight:700;' : ''}">${value}</td>
    </tr>`;

  const html = `
    <!doctype html>
    <html lang="en">
      <body style="margin:0;padding:0;background:#eef2f7;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;color:#172033;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#eef2f7;">
          <tr>
            <td align="center" style="padding:28px 12px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:620px;background:#ffffff;border-radius:14px;border:1px solid #dbe3ef;overflow:hidden;">
                <tr>
                  <td style="padding:22px 28px;background:#004242;">
                    <img src="${logoUrl}" alt="${escapeHtml(companyName)}" height="44" style="display:block;height:44px;border:0;" />
                  </td>
                </tr>
                <tr>
                  <td style="padding:28px;">
                    <h2 style="margin:0 0 8px;font-size:22px;color:#0f172a;">Congratulations, you won!</h2>
                    <p style="margin:0 0 20px;font-size:15px;line-height:1.5;color:#334155;">
                      Hello ${escapeHtml(params.customerName)}, your payment was successful and your item is ready for pickup scheduling.
                    </p>

                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;margin-bottom:20px;">
                      <tr><td style="padding:14px 16px;">
                        <div style="font-size:12px;color:#64748b;text-transform:uppercase;letter-spacing:.04em;">Item</div>
                        <div style="font-size:16px;font-weight:700;color:#0f172a;margin-top:2px;">${escapeHtml(params.productTitle)}</div>
                        <div style="font-size:13px;color:#475569;margin-top:4px;">Inventory ID: ${escapeHtml(params.inventoryId)} &nbsp;|&nbsp; Invoice: ${escapeHtml(params.invoiceNumber)}</div>
                      </td></tr>
                    </table>

                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-top:1px solid #e2e8f0;">
                      ${row('Winning bid', money(charges.subtotal))}
                      ${charges.buyerPremiumAmount > 0 ? row(`Buyer premium (${charges.buyerPremiumRate ?? AUCTION_FEE_RATES.BUYER_PREMIUM_RATE}%)`, money(charges.buyerPremiumAmount)) : ''}
                      ${row(`${escapeHtml(charges.stateTaxLabel || 'Virginia Sales Tax')} (${charges.stateTaxRate ?? AUCTION_FEE_RATES.VIRGINIA_SALES_TAX_RATE}%)`, money(charges.salesTaxAmount))}
                      ${row(`Credit card fee (${charges.creditCardFeeRate ?? AUCTION_FEE_RATES.CREDIT_CARD_FEE_RATE}%)`, money(charges.creditCardFeeAmount ?? 0))}
                    </table>
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-top:2px solid #0f172a;">
                      ${row('Total paid', money(charges.totalAmount), true)}
                    </table>

                    <div style="margin-top:26px;padding:18px;border:1px dashed #94a3b8;border-radius:10px;text-align:center;">
                      <div style="font-size:12px;color:#64748b;text-transform:uppercase;letter-spacing:.04em;">Pickup code</div>
                      <div style="font-size:26px;font-weight:700;letter-spacing:.12em;color:#004242;margin:4px 0 14px;">${escapeHtml(params.pickupCode)}</div>
                      ${hasQr ? '<img src="cid:pickup-qr" alt="Pickup QR code" width="160" height="160" style="display:inline-block;border:0;" />' : ''}
                      ${hasBarcode ? '<div style="margin-top:12px;"><img src="cid:item-barcode" alt="Item barcode" style="display:inline-block;max-width:100%;border:0;" /></div>' : ''}
                      <div style="font-size:12px;color:#64748b;margin-top:10px;">Show this at the warehouse when you pick up.</div>
                    </div>

                    <p style="margin:26px 0 16px;font-size:14px;line-height:1.5;color:#334155;">
                      Please schedule your pickup from your dashboard before visiting the warehouse.
                    </p>
                    <a href="${ordersUrl}" style="display:inline-block;background:#FF5A1F;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:12px 22px;border-radius:8px;">Schedule my pickup</a>
                  </td>
                </tr>
                <tr>
                  <td style="padding:16px 28px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;">
                    ${escapeHtml(companyName)} &middot; Keep this email as your receipt.
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
    </html>
  `;

  await sendEmail({
    to: params.to,
    subject: `You won ${params.productTitle} - Invoice ${params.invoiceNumber}`,
    html,
    attachments,
  });
};

const createPaidInvoice = async (params: {
  auctionId: string;
  productId: string;
  customerId: string;
  inventoryId: string;
  amount: number;
  charges?: InvoiceChargeBreakdown;
  stripePaymentIntentId?: string;
  productTitle: string;
}) => {
  const customer = await User.findById(params.customerId);
  if (!customer) {
    throw new AppError('Customer not found', StatusCodes.NOT_FOUND);
  }

  const pickupToken = crypto.randomBytes(32).toString('hex');
  const pickupCode = generatePickupCode();
  const pickupQrDataUrl = await createPickupQrDataUrl(pickupToken);
  const charges = params.charges ?? {
    subtotal: params.amount,
    buyerPremiumRate: AUCTION_FEE_RATES.BUYER_PREMIUM_RATE,
    buyerPremiumAmount: 0,
    salesTaxAmount: 0,
    taxableAmount: params.amount,
    creditCardFeeRate: AUCTION_FEE_RATES.CREDIT_CARD_FEE_RATE,
    creditCardFeeAmount: 0,
    totalAmount: params.amount,
    stateTaxRate: AUCTION_FEE_RATES.VIRGINIA_SALES_TAX_RATE,
    stateTaxState: 'VA',
    stateTaxLabel: 'Virginia Sales Tax',
  };

  const invoice = await Invoice.create({
    invoiceNumber: await generateInvoiceNumber(),
    auction: new Types.ObjectId(params.auctionId),
    product: new Types.ObjectId(params.productId),
    customer: new Types.ObjectId(params.customerId),
    inventoryId: params.inventoryId,
    amount: charges.totalAmount,
    subtotal: charges.subtotal,
    buyerPremiumRate: charges.buyerPremiumRate,
    buyerPremiumAmount: charges.buyerPremiumAmount,
    salesTaxAmount: charges.salesTaxAmount,
    taxableAmount: charges.taxableAmount,
    creditCardFeeRate: charges.creditCardFeeRate,
    creditCardFeeAmount: charges.creditCardFeeAmount,
    totalAmount: charges.totalAmount,
    stateTaxRate: charges.stateTaxRate,
    stateTaxState: charges.stateTaxState,
    stateTaxLabel: charges.stateTaxLabel,
    status: 'paid',
    stripePaymentIntentId: params.stripePaymentIntentId,
    pickupCode,
    pickupTokenHash: hashPickupToken(pickupToken),
    pickupQrDataUrl,
    paidAt: new Date(),
  });

  await sendWinnerInvoiceEmail({
    to: customer.email,
    customerName: `${customer.firstName} ${customer.lastName}`,
    productTitle: params.productTitle,
    inventoryId: params.inventoryId,
    invoiceNumber: invoice.invoiceNumber,
    charges,
    pickupCode,
    pickupQrDataUrl,
  });

  return invoice;
};

const createFailedPaymentInvoice = async (params: {
  auctionId: string;
  productId: string;
  customerId: string;
  inventoryId: string;
  amount: number;
  charges?: InvoiceChargeBreakdown;
  failureReason: string;
}) => {
  const pickupToken = crypto.randomBytes(32).toString('hex');
  const charges = params.charges ?? {
    subtotal: params.amount,
    buyerPremiumRate: AUCTION_FEE_RATES.BUYER_PREMIUM_RATE,
    buyerPremiumAmount: 0,
    salesTaxAmount: 0,
    taxableAmount: params.amount,
    creditCardFeeRate: AUCTION_FEE_RATES.CREDIT_CARD_FEE_RATE,
    creditCardFeeAmount: 0,
    totalAmount: params.amount,
    stateTaxRate: AUCTION_FEE_RATES.VIRGINIA_SALES_TAX_RATE,
    stateTaxState: 'VA',
    stateTaxLabel: 'Virginia Sales Tax',
  };

  return Invoice.create({
    invoiceNumber: await generateInvoiceNumber(),
    auction: new Types.ObjectId(params.auctionId),
    product: new Types.ObjectId(params.productId),
    customer: new Types.ObjectId(params.customerId),
    inventoryId: params.inventoryId,
    amount: charges.totalAmount,
    subtotal: charges.subtotal,
    buyerPremiumRate: charges.buyerPremiumRate,
    buyerPremiumAmount: charges.buyerPremiumAmount,
    salesTaxAmount: charges.salesTaxAmount,
    taxableAmount: charges.taxableAmount,
    creditCardFeeRate: charges.creditCardFeeRate,
    creditCardFeeAmount: charges.creditCardFeeAmount,
    totalAmount: charges.totalAmount,
    stateTaxRate: charges.stateTaxRate,
    stateTaxState: charges.stateTaxState,
    stateTaxLabel: charges.stateTaxLabel,
    status: 'payment_failed',
    pickupCode: generatePickupCode(),
    pickupTokenHash: hashPickupToken(pickupToken),
    paymentFailureReason: params.failureReason,
  });
};

// A retried payment went through: turn the "payment failed" invoice into a paid one and
// send the customer the winner email they did not get the first time.
const markFailedInvoicePaid = async (params: {
  auctionId: string;
  productId: string;
  customerId: string;
  stripePaymentIntentId: string;
  productTitle: string;
}) => {
  // The stored hash cannot be reversed into a QR code, so issue a fresh pickup token.
  const pickupToken = crypto.randomBytes(32).toString('hex');
  const pickupQrDataUrl = await createPickupQrDataUrl(pickupToken);

  const invoice = await Invoice.findOneAndUpdate(
    {
      auction: new Types.ObjectId(params.auctionId),
      product: new Types.ObjectId(params.productId),
      customer: new Types.ObjectId(params.customerId),
      status: 'payment_failed',
    },
    {
      $set: {
        status: 'paid',
        paidAt: new Date(),
        stripePaymentIntentId: params.stripePaymentIntentId,
        pickupTokenHash: hashPickupToken(pickupToken),
        pickupQrDataUrl,
      },
      $unset: { paymentFailureReason: 1 },
    },
    { new: true },
  );
  if (!invoice) return null;

  const customer = await User.findById(params.customerId);
  if (customer) {
    await sendWinnerInvoiceEmail({
      to: customer.email,
      customerName: `${customer.firstName} ${customer.lastName}`,
      productTitle: params.productTitle,
      inventoryId: invoice.inventoryId,
      invoiceNumber: invoice.invoiceNumber,
      charges: invoice.toObject() as unknown as InvoiceChargeBreakdown,
      pickupCode: invoice.pickupCode,
      pickupQrDataUrl,
    });
  }

  return invoice;
};

// Adds the pickup date, time and status of each auction invoice, read from the pickup request.
const withPickupAppointments = async (invoices: any[]) => {
  const auctionIds = invoices.map((invoice) => invoice.auction?._id).filter(Boolean);
  if (!auctionIds.length) return invoices;

  const lots = await AuctionProduct.find({ auctionId: { $in: auctionIds } }).select('auctionId productId');
  const requests = await PickupSchedule.find({ auctionProductId: { $in: lots.map((lot) => lot._id) } });
  const requestByLot = new Map(requests.map((r) => [String(r.auctionProductId), r]));
  const lotByItem = new Map(lots.map((lot) => [`${lot.auctionId}:${lot.productId}`, String(lot._id)]));

  return invoices.map((invoice) => {
    const lotId = lotByItem.get(`${invoice.auction?._id}:${invoice.product?._id}`);
    const request = lotId ? requestByLot.get(lotId) : undefined;
    if (!request) return invoice;
    return {
      ...invoice.toJSON(),
      pickupAppointment: {
        date: request.pickupDate,
        time: request.pickupTime,
        status: request.status,
      },
    };
  });
};

const getMyInvoices = async (email: string) => {
  const user = await User.findOne({ email });
  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  const invoices = await Invoice.find({ customer: user._id })
    .populate('product')
    .populate('auction')
    .sort({ createdAt: -1 });
  return withPickupAppointments(invoices);
};

const getAllInvoices = async () => {
  const invoices = await Invoice.find()
    .populate('customer', 'firstName lastName email phone')
    .populate('product')
    .populate('auction')
    .sort({ createdAt: -1 });
  return withPickupAppointments(invoices);
};

const invoiceService = {
  createPaidInvoice,
  createFailedPaymentInvoice,
  markFailedInvoicePaid,
  getMyInvoices,
  getAllInvoices,
};

export default invoiceService;
