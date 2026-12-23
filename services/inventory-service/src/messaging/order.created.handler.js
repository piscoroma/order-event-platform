const { buildHeaders, getBackoffMs } = require('@order-event-platform/shared/messaging/consumer.utils');

const { LeaseLostError } = require('../errors/inventory.errors');

const MAX_RETRIES = 5;
// Errors that a retry can not fix. Any other error, a database one included,
// is considered temporary.
const DEFINITIVE_ERRORS = [
   'InsufficientStockError', 'NotFoundError', 'ValidationError', 'CastError'
];
// Not shorter than the processing lease of the inventory service.
const BUSY_RETRY_DELAY_MS = 30_000;

function createOrderCreatedHandler({ js, inventoryService, logger }) {

   async function handle(msg, payload){
      if (!payload?.orderId || !Array.isArray(payload?.items) || payload.items.length === 0) {
         logger.warn('Invalid payload, discarding message', { payload, orderId: payload?.orderId });
         await js.publish(
            'inventory.reservation.failed',
            JSON.stringify({ reason: "Invalid Payload", payload }),
            { headers: buildHeaders() }
         );
         inventoryService.recordInvalidPayload();
         logger.info('Pub on inventory.reservation.failed', {orderId: payload?.orderId});
         msg.ack();
         return 'ack';
      }
      
      const orderId = payload.orderId;
      const delivery = msg.info.deliveryCount ?? 1;

      logger.info('An event order.created is arrived', {orderId, delivery});
      
      const { outcome, lockedAt, failures } =
         await inventoryService.tryStartProcessing(orderId);

      if (outcome === 'done') {
         logger.info('Order already processed, skipping message', { orderId });
         msg.ack();
         return 'ack';
      }

      if (outcome === 'busy') {
         logger.info('Order being processed, retrying later', { orderId });
         msg.nak(BUSY_RETRY_DELAY_MS);
         return 'nak';
      }

      try {
         logger.info('Start processing order', {orderId});
         await inventoryService.reserveItems(orderId, lockedAt, payload.items);

         msg.ack();
         return 'ack'

      } catch (err) {
         if (err instanceof LeaseLostError) {
            // Another consumer took over: leave the order to it.
            logger.warn('Processing lease lost, retrying later', { orderId });
            msg.nak(BUSY_RETRY_DELAY_MS);
            return 'nak';
         }

         const retryable = !DEFINITIVE_ERRORS.includes(err.name);

         logger.info(
            'Reservation failed', 
            {orderId, retryable, error: err.message}
         );

         if (!retryable) {
            // Business failure
            await inventoryService.failReservation(orderId, lockedAt, err);

            msg.ack();
            return 'ack'
         }

         // Deliveries spent waiting for the lease are not attempts.
         const attempt = failures + 1;

         // max retry reached, send DLQ
         if (attempt >= MAX_RETRIES) {
            await inventoryService.failReservation(
               orderId, lockedAt, err,
               { attempt, originalSubject: msg.subject }
            );
            logger.info('Max retries reached, order sent to DLQ', {orderId});

            msg.ack();
            return 'ack';
         }

         // delegate retry to JetStream
         await inventoryService.resetProcessing(orderId, lockedAt);
         msg.nak(getBackoffMs(attempt));
         return 'nak'
      }
   }

   return { handle };
}

module.exports = { createOrderCreatedHandler }