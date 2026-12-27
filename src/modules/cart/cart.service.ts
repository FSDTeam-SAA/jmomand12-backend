import { StatusCodes } from 'http-status-codes';
import AppError from '../../errors/AppError';
import AuctionProduct from '../AuctionProduct/AuctionProduct.model';
import Product from '../product/product.model';
import { User } from '../user/user.model';
import { ICart } from './cart.interface';
import { Cart } from './cart.model';

const addToCartOrWishlist = async (email: string, payload: ICart) => {
  const { productId, quantity = 1, type } = payload;

  // Find user
  const user = await User.findOne({ email });
  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  // Find product - support both Product ID and AuctionProduct ID
  let targetProductId = productId;
  let product = await Product.findById(targetProductId);
  if (!product) {
    const auctionProduct = await AuctionProduct.findById(productId);
    if (auctionProduct?.productId) {
      targetProductId = auctionProduct.productId as any;
      product = await Product.findById(targetProductId);
    }
  }

  if (!product) {
    throw new AppError('Product not found', StatusCodes.NOT_FOUND);
  }

  // Stock validation (only for cart)
  if (type === 'cart') {
    if (product.type !== 'for_sale') {
      throw new AppError(
        'Only for sale products can be added to cart',
        StatusCodes.BAD_REQUEST,
      );
    }

    if (product.inventoryStatus !== 'available') {
      throw new AppError('This item is no longer available.', StatusCodes.BAD_REQUEST);
    }

    // Units held by other customers' in-progress checkouts are not available
    const available = (product.quantity || 0) - (product.reservedQuantity || 0);

    if (available <= 0) {
      throw new AppError(
        'Product is currently unavailable. Another customer is checking out with it.',
        StatusCodes.BAD_REQUEST,
      );
    }

    if (quantity > available) {
      throw new AppError(
        `Only ${available} item(s) available in stock`,
        StatusCodes.BAD_REQUEST,
      );
    }
  }

  // Check existing cart/wishlist item
  const existingItem = await Cart.findOne({
    userId: user._id,
    productId: targetProductId,
    type,
  });

  if (existingItem) {
    if (type === 'cart') {
      const newQuantity = (existingItem.quantity || 1) + quantity;

      const availableForCart = (product.quantity || 0) - (product.reservedQuantity || 0);
      if (newQuantity > availableForCart) {
        throw new AppError(
          `Only ${Math.max(0, availableForCart)} item(s) available in stock`,
          StatusCodes.BAD_REQUEST,
        );
      }

      existingItem.quantity = newQuantity;
      await existingItem.save();

      return existingItem;
    }

    throw new AppError('Product already exists in wishlist', StatusCodes.BAD_REQUEST);
  }

  // Create new cart/wishlist item
  const newItem = await Cart.create({
    userId: user._id,
    productId: targetProductId,
    type,
    ...(type === 'cart' && { quantity }),
  });

  return newItem;
};

const getMyCartItems = async (email: string) => {
  const user = await User.findOne({ email });
  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  const cartItems = await Cart.find({ userId: user._id, type: 'cart' }).populate('productId');

  return cartItems;
};

const getMyWishListItems = async (email: string) => {
  const user = await User.findOne({ email });
  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  const wishListItems = await Cart.find({ userId: user._id, type: 'wishlist' }).populate(
    'productId',
  );

  return wishListItems;
};

const removeCartOrWishlistItem = async (email: string, cartItemId: string) => {
  const user = await User.findOne({ email });

  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  // Attempt to find by cart item _id first
  let item = await Cart.findOne({
    _id: cartItemId,
    userId: user._id,
  });

  // If not found, check if cartItemId is actually a productId or auctionProductId
  if (!item) {
    let targetProductId = cartItemId;
    const auctionProduct = await AuctionProduct.findById(cartItemId);
    if (auctionProduct?.productId) {
      targetProductId = auctionProduct.productId.toString();
    }

    item = await Cart.findOne({
      userId: user._id,
      productId: targetProductId,
      type: 'wishlist',
    });
  }

  if (!item) {
    throw new AppError('Item not found', StatusCodes.NOT_FOUND);
  }

  await Cart.findByIdAndDelete(item._id);

  return null;
};

const updateCartQuantity = async (
  email: string,
  cartItemId: string,
  action: 'increase' | 'decrease',
) => {
  const user = await User.findOne({ email });

  if (!user) {
    throw new AppError('User not found', StatusCodes.NOT_FOUND);
  }

  const cartItem = await Cart.findOne({
    _id: cartItemId,
    userId: user._id,
    type: 'cart',
  });

  if (!cartItem) {
    throw new AppError('Cart item not found', StatusCodes.NOT_FOUND);
  }

  const product = await Product.findById(cartItem.productId);

  if (!product) {
    throw new AppError('Product not found', StatusCodes.NOT_FOUND);
  }

  if (action === 'increase') {
    const availableToIncrease = (product.quantity || 0) - (product.reservedQuantity || 0);
    if (availableToIncrease <= 0 || cartItem.quantity! >= availableToIncrease) {
      throw new AppError(
        `Only ${Math.max(0, availableToIncrease)} item(s) available in stock`,
        StatusCodes.BAD_REQUEST,
      );
    }

    cartItem.quantity = (cartItem.quantity || 1) + 1;
  }

  if (action === 'decrease') {
    if ((cartItem.quantity || 1) <= 1) {
      throw new AppError('Quantity cannot be less than 1', StatusCodes.BAD_REQUEST);
    }

    cartItem.quantity = (cartItem.quantity || 1) - 1;
  }

  await cartItem.save();

  return cartItem;
};

const cartService = {
  addToCartOrWishlist,
  getMyCartItems,
  getMyWishListItems,
  removeCartOrWishlistItem,
  updateCartQuantity,
};

export default cartService;
