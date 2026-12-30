const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Types } = require('mongoose');
const { loadTs, query, evalExpr } = require('./helpers/load-ts.cjs');

// In-memory stand-ins for the Mongo models. Single-document updates are applied
// without yielding, mirroring how MongoDB applies one conditional update atomically.
// (The real `$expr` guard is exercised in the manual verification steps.)
function buildWorld() {
  const products = new Map();
  const orders = new Map();
  const carts = [];
  const users = new Map();
  const sent = { confirmations: [], refunds: [] };
  const stripeCalls = { sessions: [], refunds: [], expired: [] };

  const addProduct = (overrides = {}) => {
    const doc = {
      _id: new Types.ObjectId(), title: 'Oak Desk', type: 'for_sale', inventoryStatus: 'available',
      quantity: 1, reservedQuantity: 0, price: 100, images: [], description: '', ...overrides,
    };
    products.set(String(doc._id), doc);
    return doc;
  };
  const addUser = (email) => {
    const doc = { _id: new Types.ObjectId(), email, firstName: 'Test', lastName: email };
    users.set(email, doc);
    return doc;
  };
  const addCartItem = (user, product, quantity = 1) =>
    carts.push({ userId: user._id, productId: product, quantity, type: 'cart' });

  const Product = {
    findOneAndUpdate: async (filter, update) => {
      const doc = products.get(String(filter._id));
      if (!doc) return null;
      if (filter.type && doc.type !== filter.type) return null;
      if (filter.inventoryStatus && doc.inventoryStatus !== filter.inventoryStatus) return null;
      const need = filter.$expr.$gte[1];
      if (doc.quantity - (doc.reservedQuantity || 0) < need) return null;
      doc.reservedQuantity = (doc.reservedQuantity || 0) + update.$inc.reservedQuantity;
      return doc;
    },
    updateOne: async (filter, stages) => {
      const doc = products.get(String(filter._id));
      if (!doc) return { matchedCount: 0 };
      for (const stage of stages) {
        const snapshot = { ...doc };
        for (const [key, expr] of Object.entries(stage.$set)) doc[key] = evalExpr(expr, snapshot);
      }
      return { matchedCount: 1 };
    },
    find: (filter) => query([...products.values()].filter((p) => filter._id.$in.some((id) => String(id) === String(p._id)))),
  };

  const matchesStatus = (cond, status) => (cond && cond.$in ? cond.$in.includes(status) : cond === status);
  const clone = (o) => ({ ...o, items: o.items.map((i) => ({ ...i })) });
  const Order = {
    create: async (data) => {
      const doc = { _id: new Types.ObjectId(), ...data, async save() {} };
      orders.set(String(doc._id), doc);
      return doc;
    },
    countDocuments: async () => 0,
    find: (filter) => query([...orders.values()].filter((o) =>
      (!filter.customer || String(o.customer) === String(filter.customer)) &&
      (!filter.status || matchesStatus(filter.status, o.status)) &&
      (filter.reservationActive === undefined || o.reservationActive === filter.reservationActive) &&
      (!filter.reservationExpiresAt || o.reservationExpiresAt <= filter.reservationExpiresAt.$lte))),
    exists: async (filter) => (orders.has(String(filter._id)) ? { _id: filter._id } : null),
    findOneAndUpdate: async (filter, update, options = {}) => {
      const doc = orders.get(String(filter._id));
      if (!doc) return null;
      if (filter.status && !matchesStatus(filter.status, doc.status)) return null;
      if (filter.reservationActive !== undefined && doc.reservationActive !== filter.reservationActive) return null;
      const before = clone(doc);
      Object.assign(doc, update.$set);
      return options.new === false ? before : doc;
    },
    updateOne: async (filter, update) => {
      const doc = orders.get(String(filter._id));
      if (doc) Object.assign(doc, update.$set);
    },
    findById: (id) => {
      const doc = orders.get(String(id));
      const q = query(doc);
      q.populate = () => query(doc && { ...doc, items: doc.items.map((i) => ({ ...i, product: products.get(String(i.product)) })) });
      return q;
    },
    findOne: (filter) => query([...orders.values()].find((o) => o.stripeSessionId === filter.stripeSessionId)),
  };

  const Cart = {
    find: (filter) => query(carts.filter((c) => String(c.userId) === String(filter.userId))),
    deleteMany: async (filter) => {
      for (let i = carts.length - 1; i >= 0; i -= 1) if (String(carts[i].userId) === String(filter.userId)) carts.splice(i, 1);
    },
  };
  const User = {
    findOne: async ({ email }) => users.get(email) || null,
    findById: async (id) => [...users.values()].find((u) => String(u._id) === String(id)) || null,
  };

  let sessionSeq = 0;
  const stripe = {
    checkout: { sessions: {
      create: async (params) => { stripeCalls.sessions.push(params); sessionSeq += 1; return { id: `cs_${sessionSeq}`, url: `https://stripe.test/${sessionSeq}` }; },
      retrieve: async (id) => ({ id, status: 'open', payment_status: 'unpaid' }),
      expire: async (id) => { stripeCalls.expired.push(id); },
    } },
    refunds: { create: async (params, opts) => { stripeCalls.refunds.push({ params, opts }); return { id: `re_${stripeCalls.refunds.length}` }; } },
  };

  const AppError = loadTs('src/errors/AppError.ts');
  const logger = { info() {}, warn() {}, error() {} };
  const reservation = loadTs('src/modules/order/order.reservation.ts', {
    '../../errors/AppError': AppError,
    '../product/product.model': Product,
    './order.model': Order,
  });
  const invoiceUtils = loadTs('src/modules/invoice/invoice.utils.ts');
  const pricing = loadTs('src/modules/order/order.pricing.ts', { '../invoice/invoice.utils': invoiceUtils });
  const orderService = loadTs('src/modules/order/order.service.ts', {
    '../../config': { default: { app: { frontendUrl: 'https://shop.test' } }, __esModule: true },
    '../../errors/AppError': AppError,
    '../../utils/pickupDays': loadTs('src/utils/pickupDays.ts'),
    '../../utils/sendEmail': async (mail) => {
      (mail.subject.includes('Refunded') ? sent.refunds : sent.confirmations).push(mail);
    },
    '../cart/cart.model': { Cart },
    '../product/product.model': Product,
    '../user/user.model': { User },
    './order.model': Order,
    '../settings/settings.model': { findOne: () => query({ stateTaxRate: 6, stateTaxConfigured: true, stateTaxLabel: 'Virginia Sales Tax' }) },
    '../../logger': logger,
    './order.pricing': pricing,
    './order.reservation': reservation,
    '../../utils/stripe.utils': { getStripe: () => stripe },
    '../../utils/sequence': { nextYearlyNumber: async () => `ORD-2026-${1001 + orders.size}` },
    '../../utils/barcode': loadTs('src/utils/barcode.ts'),
  }).default;

  return { addProduct, addUser, addCartItem, products, orders, carts, sent, stripeCalls, reservation, orderService, AppError };
}

const items = (product, quantity = 1) => [{ product: product._id, quantity, title: product.title }];

test('two simultaneous reservations for the last unit: exactly one wins', async () => {
  const w = buildWorld();
  const desk = w.addProduct({ quantity: 1 });

  const results = await Promise.allSettled([
    w.reservation.reserveItems(items(desk)),
    w.reservation.reserveItems(items(desk)),
  ]);

  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const loser = results.find((r) => r.status === 'rejected');
  assert.equal(loser.reason.statusCode, 409);
  assert.match(loser.reason.message, /no longer available/);
  assert.equal(desk.reservedQuantity, 1);
});

test('a failed multi-item reservation rolls back the items it already held', async () => {
  const w = buildWorld();
  const a = w.addProduct({ quantity: 5 });
  const b = w.addProduct({ quantity: 0 });

  await assert.rejects(w.reservation.reserveItems([...items(a, 2), ...items(b)]), /no longer available/);
  assert.equal(a.reservedQuantity, 0);
});

test('two simultaneous checkouts for the last unit: one gets a Stripe session, the other is told it is unavailable and is never charged', async () => {
  const w = buildWorld();
  const desk = w.addProduct({ quantity: 1, price: 100 });
  const alice = w.addUser('alice@example.com');
  const bob = w.addUser('bob@example.com');
  w.addCartItem(alice, desk);
  w.addCartItem(bob, desk);

  const results = await Promise.allSettled([
    w.orderService.checkout('alice@example.com'),
    w.orderService.checkout('bob@example.com'),
  ]);

  const ok = results.filter((r) => r.status === 'fulfilled');
  const failed = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(failed.length, 1);
  assert.match(failed[0].reason.message, /unavailable|no longer available/);
  assert.equal(w.stripeCalls.sessions.length, 1, 'only the winner reaches Stripe');
  assert.equal(desk.reservedQuantity, 1);
  assert.equal(desk.quantity, 1, 'stock is only deducted once paid');

  const session = w.stripeCalls.sessions[0];
  assert.ok(session.expires_at > Date.now() / 1000 + 30 * 60, 'Stripe session lives at least 30 minutes');
  const total = session.line_items.reduce((sum, li) => sum + li.price_data.unit_amount * li.quantity, 0);
  assert.equal(total, 10600, 'Stripe charges subtotal + 6% tax');
  assert.match(session.line_items[1].price_data.product_data.name, /Virginia Sales Tax \(6%\)/);

  const order = [...w.orders.values()][0];
  assert.equal(order.subtotal, 100);
  assert.equal(order.salesTaxAmount, 6);
  assert.equal(order.totalAmount, 106);
});

test('releasing a hold (expiry / cancel) frees the unit for the next customer, and release is idempotent', async () => {
  const w = buildWorld();
  const desk = w.addProduct({ quantity: 1 });
  const alice = w.addUser('alice@example.com');
  w.addCartItem(alice, desk);
  await w.orderService.checkout('alice@example.com');
  const order = [...w.orders.values()][0];
  assert.equal(desk.reservedQuantity, 1);

  await w.orderService.processCheckoutSessionExpired({ metadata: { checkoutType: 'cart', orderId: String(order._id) } });
  await w.orderService.processCheckoutSessionExpired({ metadata: { checkoutType: 'cart', orderId: String(order._id) } });

  assert.equal(order.status, 'cancelled');
  assert.equal(desk.reservedQuantity, 0);
  await w.reservation.reserveItems(items(desk)); // a different customer can now take it
  assert.equal(desk.reservedQuantity, 1);
});

test('payment on a live hold converts it into a sale and marks the last unit unavailable', async () => {
  const w = buildWorld();
  const desk = w.addProduct({ quantity: 1 });
  const alice = w.addUser('alice@example.com');
  w.addCartItem(alice, desk);
  await w.orderService.checkout('alice@example.com');
  const order = [...w.orders.values()][0];

  const session = { payment_status: 'paid', payment_intent: 'pi_1', metadata: { checkoutType: 'cart', orderId: String(order._id) } };
  const first = await w.orderService.processCheckoutSessionCompleted(session);
  const duplicate = await w.orderService.processCheckoutSessionCompleted(session); // webhook + success page

  assert.equal(first.success, true);
  assert.equal(duplicate.alreadyProcessed, true);
  assert.equal(order.status, 'paid');
  assert.equal(desk.quantity, 0);
  assert.equal(desk.reservedQuantity, 0);
  assert.equal(desk.inventoryStatus, 'unavailable');
  assert.equal(w.sent.confirmations.length, 1);
  assert.match(w.sent.confirmations[0].html, /Virginia Sales Tax \(6%\)/);
  assert.equal(w.carts.length, 0);
});

test('paid after the hold lapsed and the unit went to someone else: automatic full refund + email, stock untouched', async () => {
  const w = buildWorld();
  const desk = w.addProduct({ quantity: 1 });
  const alice = w.addUser('alice@example.com');
  const bob = w.addUser('bob@example.com');
  w.addCartItem(alice, desk);
  await w.orderService.checkout('alice@example.com');
  const aliceOrder = [...w.orders.values()][0];

  // Alice's checkout session expires, Bob grabs the last unit...
  await w.orderService.processCheckoutSessionExpired({ metadata: { checkoutType: 'cart', orderId: String(aliceOrder._id) } });
  w.addCartItem(bob, desk);
  await w.orderService.checkout('bob@example.com');
  assert.equal(desk.reservedQuantity, 1);

  // ...but Alice's payment still arrives.
  const session = { payment_status: 'paid', payment_intent: 'pi_alice', metadata: { checkoutType: 'cart', orderId: String(aliceOrder._id) } };
  const result = await w.orderService.processCheckoutSessionCompleted(session);
  const again = await w.orderService.processCheckoutSessionCompleted(session);

  assert.equal(result.refunded, true);
  assert.equal(again.alreadyProcessed, true);
  assert.equal(w.stripeCalls.refunds.length, 1);
  assert.equal(w.stripeCalls.refunds[0].params.payment_intent, 'pi_alice');
  assert.equal(aliceOrder.status, 'refunded');
  assert.equal(aliceOrder.refundId, 're_1');
  assert.equal(w.sent.refunds.length, 1);
  assert.equal(w.sent.confirmations.length, 0);
  assert.equal(desk.quantity, 1, 'stock is not deducted for the refunded order');
  assert.equal(desk.reservedQuantity, 1, "Bob's hold is untouched");
});

test('paid after the hold lapsed but the unit is still free: the order is honored, no refund', async () => {
  const w = buildWorld();
  const desk = w.addProduct({ quantity: 1 });
  const alice = w.addUser('alice@example.com');
  w.addCartItem(alice, desk);
  await w.orderService.checkout('alice@example.com');
  const order = [...w.orders.values()][0];
  await w.orderService.processCheckoutSessionExpired({ metadata: { checkoutType: 'cart', orderId: String(order._id) } });

  const result = await w.orderService.processCheckoutSessionCompleted({
    payment_status: 'paid', payment_intent: 'pi_1', metadata: { checkoutType: 'cart', orderId: String(order._id) },
  });

  assert.equal(result.refunded, undefined);
  assert.equal(order.status, 'paid');
  assert.equal(desk.quantity, 0);
  assert.equal(w.stripeCalls.refunds.length, 0);
});

test('the expiry sweeper releases only reservations whose window has passed', async () => {
  const w = buildWorld();
  const desk = w.addProduct({ quantity: 2 });
  const alice = w.addUser('alice@example.com');
  const bob = w.addUser('bob@example.com');
  w.addCartItem(alice, desk);
  w.addCartItem(bob, desk);
  await w.orderService.checkout('alice@example.com');
  await w.orderService.checkout('bob@example.com');
  const [aliceOrder, bobOrder] = [...w.orders.values()];
  aliceOrder.reservationExpiresAt = new Date(Date.now() - 1000);

  const released = await w.orderService.releaseExpiredReservations();

  assert.equal(released, 1);
  assert.equal(aliceOrder.status, 'cancelled');
  assert.equal(bobOrder.status, 'pending');
  assert.equal(desk.reservedQuantity, 1);
});

test('the Buy Now confirmation email attaches the pickup QR and one barcode per item', async () => {
  const w = buildWorld();
  const desk = w.addProduct({ inventoryId: 'INV-100' });
  const lamp = w.addProduct({ title: 'Lamp', inventoryId: 'INV-101' });
  const alice = w.addUser('alice@example.com');
  w.addCartItem(alice, desk);
  w.addCartItem(alice, lamp);
  await w.orderService.checkout('alice@example.com');
  const order = [...w.orders.values()][0];
  await w.orderService.processCheckoutSessionCompleted({
    payment_status: 'paid', payment_intent: 'pi_1', metadata: { checkoutType: 'cart', orderId: String(order._id) },
  });

  const mail = w.sent.confirmations[0];
  assert.deepEqual(mail.attachments.map((a) => a.cid), ['pickup-qr', 'item-barcode-0', 'item-barcode-1']);
  for (const attachment of mail.attachments) {
    assert.equal(attachment.content.subarray(1, 4).toString(), 'PNG');
    assert.ok(mail.html.includes(`cid:${attachment.cid}`), attachment.cid);
  }
  assert.ok(!mail.html.includes('data:image'), 'mail apps block data: images');
  assert.match(mail.html, /INV-101/);
});
