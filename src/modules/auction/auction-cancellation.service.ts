import { Types } from 'mongoose';
import Bid from '../bid/bid.model';
import { User } from '../user/user.model';
import sendEmail from '../../utils/sendEmail';
import { createNotification } from '../../socket/notification.service';
import { companyName } from '../../lib/globalType';
import logger from '../../logger';

const escapeHtml = (value: string) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * Tells everyone who bid on a lot that it was withdrawn, with the admin's reason.
 * Bids themselves are never deleted, so the bid history is preserved.
 */
export const notifyBiddersOfCancellation = async (params: {
  auctionProductId: Types.ObjectId;
  productTitle: string;
  reason: string;
}): Promise<number> => {
  const bidderIds = await Bid.distinct('bidderId', { auctionProductId: params.auctionProductId });
  if (!bidderIds.length) return 0;

  const users = await User.find({ _id: { $in: bidderIds } }).select('firstName email');
  const title = escapeHtml(params.productTitle);
  const reason = escapeHtml(params.reason);

  await Promise.all(
    users.map(async (user) => {
      try {
        await createNotification({
          to: new Types.ObjectId(String(user._id)),
          id: params.auctionProductId,
          type: 'auction_cancelled',
          message: `"${params.productTitle}" was withdrawn from the auction. Reason: ${params.reason}`,
        });
      } catch (error: any) {
        logger.warn({ error: error?.message, userId: String(user._id) }, 'Withdraw notification failed');
      }

      if (user.email) {
        await sendEmail({
          to: user.email,
          subject: `Auction item withdrawn: ${params.productTitle}`,
          html: `
            <div style="font-family:Arial,sans-serif;line-height:1.5;color:#111;max-width:560px;">
              <h2 style="margin:0 0 12px;">Auction item withdrawn</h2>
              <p>Hello ${escapeHtml(user.firstName || 'bidder')},</p>
              <p>The item <strong>${title}</strong> you bid on has been withdrawn from the auction.</p>
              <p><strong>Reason:</strong> ${reason}</p>
              <p>You will not be charged for this item. We apologise for the inconvenience.</p>
              <p style="color:#64748b;font-size:12px;">${escapeHtml(companyName)}</p>
            </div>
          `,
        });
      }
    }),
  );

  return users.length;
};
