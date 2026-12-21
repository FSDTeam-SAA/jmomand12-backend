import cron from 'node-cron';
import logger from '../logger';
import { activateAuctionsJob } from './jobs/activate-auctions.job';
import { closeAuctionsJob } from './jobs/close-auctions.job';
import { releaseExpiredReservationsJob } from './jobs/release-expired-reservations.job';
import { processPaymentRetriesJob } from './jobs/process-payment-retries.job';
import { processLastHourSystemBidsJob } from './jobs/process-last-hour-system-bids.job';

export const startAuctionCronJobs = (): void => {
  logger.info('Registering auction cron jobs');

  cron.schedule(
    '* * * * *',
    async () => {
      try {
        await activateAuctionsJob();
        await processLastHourSystemBidsJob();
      } catch (error: any) {
        logger.error({ error }, 'Auction activation / last-hour auto-bids cron job failed');
      }
    },
    {
      scheduled: true,
      timezone: 'UTC',
    },
  );

  cron.schedule(
    '* * * * *',
    async () => {
      try {
        await closeAuctionsJob();
      } catch (error: any) {
        logger.error({ error }, 'Auction close cron job failed');
      }
    },
    {
      scheduled: true,
      timezone: 'UTC',
    },
  );

  // Release stock held by abandoned Buy Now checkouts
  cron.schedule(
    '* * * * *',
    async () => {
      try {
        await releaseExpiredReservationsJob();
      } catch (error: any) {
        logger.error({ error }, 'Expired reservation release cron job failed');
      }
    },
    {
      scheduled: true,
      timezone: 'UTC',
    },
  );

  // Process payment retries every 5 minutes
  cron.schedule(
    '*/5 * * * *',
    async () => {
      try {
        await processPaymentRetriesJob();
      } catch (error: any) {
        logger.error({ error }, 'Payment retry cron job failed');
      }
    },
    {
      scheduled: true,
      timezone: 'UTC',
    },
  );

  logger.info('Auction cron jobs scheduled');
};

