import { Router } from 'express';
import userRouter from '../modules/user/user.router';
import authRouter from '../modules/auth/auth.router';
import contactRouter from '../modules/contact/contact.router';
import productRouter from '../modules/product/product.router';
import auctionRouter from '../modules/auction/auction.router';
import paymentRouter from '../modules/payment/payment.router';
import barcodeRouter from '../modules/barcode/barcode.router';
import invoiceRouter from '../modules/invoice/invoice.router';
import pickupRouter from '../modules/pickup/pickup.router';
import notificationRouter from '../modules/notification/notification.router';
import settingsRouter from '../modules/settings/settings.router';
import reportRouter from '../modules/report/report.router';
import categoryRouter from '../modules/category/category.router';
import auctionProductRouter from '../modules/AuctionProduct/AuctionProduct.router';
import bidRouter from '../modules/bid/bid.router';
import cartRouter from '../modules/cart/cart.router';
import orderRouter from '../modules/order/order.router';
import newsletterRouter from '../modules/newsletter/newsletter.router';
import pickupScheduleRouter from '../modules/pickupSchedule/pickupSchedule.router';

const router = Router();

const moduleRoutes = [
  { path: '/users', route: userRouter },
  { path: '/auth', route: authRouter },
  { path: '/contacts', route: contactRouter },
  { path: '/products', route: productRouter },
  { path: '/category', route: categoryRouter },
  { path: '/auctions', route: auctionRouter },
  { path: '/payment', route: paymentRouter },
  { path: '/payments', route: paymentRouter },
  { path: '/invoices', route: invoiceRouter },
  { path: '/barcodes', route: barcodeRouter },
  { path: '/pickups', route: pickupRouter },
  { path: '/notifications', route: notificationRouter },
  { path: '/settings', route: settingsRouter },
  { path: '/reports', route: reportRouter },
  {
    path: '/auction-products',
    route: auctionProductRouter,
  },
  {
    path: '/bid',
    route: bidRouter,
  },
  {
    path: '/carts',
    route: cartRouter,
  },
  {
    path: '/orders',
    route: orderRouter,
  },
  {
    path: '/newsletters',
    route: newsletterRouter,
  },
  {
    path: '/pickup-schedules',
    route: pickupScheduleRouter,
  },
];

moduleRoutes.forEach((route) => router.use(route.path, route.route));

export default router;
