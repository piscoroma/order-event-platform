const { buildHeaders, getBackoffMs } = require('@order-event-platform/shared/messaging/consumer.utils');

const { AlreadyProcessingError } = require('../errors/inventory.errors');

const MAX_RETRIES = 3;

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
      const attempt = msg.info.deliveryCount ?? 1;

      logger.info('An event order.created is arrived', {orderId, attempt});
      
      if (await inventoryService.isProcessed(orderId)) {
         logger.info('Order already processed, skipping message', {orderId});
         msg.ack();
         return 'ack';
      }

      try {
         await inventoryService.markProcessing(orderId);
      } catch (err) {
         if (err instanceof AlreadyProcessingError) {
            logger.info('Order already being processed, skipping message', {orderId});
            msg.ack();
            return 'ack';
         }
         throw err;
      }

      try {
         logger.info('Start processing order', {orderId});
         await inventoryService.reserveItems(orderId, payload.items);

         msg.ack();
         return 'ack'

      } catch (err) {
         const retryable =
            ['ETIMEDOUT', 'ECONNRESET', 'EPIPE'].includes(err.code) ||
            err.retryable === true;

         logger.info(
            'Reservation failed', 
            {orderId, retryable, error: err.message}
         );

         if (!retryable) {
            // Business failure
            await inventoryService.failReservation(orderId, err);

            msg.ack();
            return 'ack'
         }

         // max retry reached, send DLQ
         if (attempt >= MAX_RETRIES) {
            await inventoryService.failReservation(
               orderId, err,
               { attempt, originalSubject: msg.subject }
            );
            logger.info('Max retries reached, order sent to DLQ', {orderId});

            msg.ack();
            return 'ack';
         }

         // delegate retry to JetStream
         await inventoryService.resetProcessing(orderId);
         msg.nak(getBackoffMs(attempt));
         return 'nak'
      }
   }

   return { handle };
}

module.exports = { createOrderCreatedHandler }