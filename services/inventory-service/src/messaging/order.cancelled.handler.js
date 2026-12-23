const { buildHeaders } = require('@order-event-platform/shared/messaging/consumer.utils');

function createOrderCancelledHandler({ js, inventoryService, logger }) {

   async function handle(msg, payload){
      const { orderId, items } = payload;

      const status = await inventoryService.getStatus(orderId);

      switch (status) {
         case undefined: // order does not exist yet
            await inventoryService.markCancelledBeforeCreation(orderId);
            msg.ack();
            return;

         case 'failed':
         case 'cancelled':
            msg.ack();
            return;

         case 'processing':
            msg.nak(30_000);
            return;

         case 'done':
            await inventoryService.releaseItems(orderId, items);
            msg.ack();
            return;
      }
   }

   return { handle }
}


module.exports = { createOrderCancelledHandler }