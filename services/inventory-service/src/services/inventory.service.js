const { NotFoundError, ValidationError } = require('@order-event-platform/shared/errors/base.errors');

const Item = require('../models/item.model');
const OrderProcessingState = require('../models/order-processing-state.model');
const { InsufficientStockError, AlreadyProcessingError } = require('../errors/inventory.errors');
const { mongoRetryWithTransaction } = require('../mongo/mongo-retry');

function createInventoryService({ 
   logger, inventoryMetrics, outboxRepository 
}) {

   const {inventoryReservationsTotal, inventoryReleasesTotal} = inventoryMetrics;

   async function listItems() {
      return Item.find();
   }

   async function getItem(id) {
      const item = await Item.findById(id);
      if (!item) throw new NotFoundError('Item', id);
      return item;
   }

   async function reserveItems(orderId, items) {
      for (const { itemId, quantity } of items) {
         if (!itemId || quantity < 1) {
            throw new ValidationError(`Invalid item entry: ${itemId}`);
         }
      }
      
      const result = await mongoRetryWithTransaction(
         async (session) => {

            let totalAmount = 0;
            const reserved = [];

            for (const { itemId, quantity } of items) {
               
               const item = await Item
                  .findById(itemId)
                  .session(session);
               
               if (!item) 
                  throw new NotFoundError('Item', itemId);
               
               if (item.stock < quantity) {
                  throw new InsufficientStockError(
                     item.name, quantity, item.stock
                  );
               }

               item.stock -= quantity;

               await item.save({ session });

               totalAmount += item.price * quantity;
               
               reserved.push({ 
                  itemId, 
                  name: item.name, 
                  quantity, 
                  unitPrice: item.price 
               });
            }

            const result = {
               reserved,
               totalAmount: Math.round(totalAmount * 100) / 100
            }

            await OrderProcessingState.findOneAndUpdate(
               { orderId },
               { status: 'done' },
               { session }
            );

            await outboxRepository.create({
               eventId: crypto.randomUUID(),
               eventType: 'inventory.reserved',
               orderId,
               payload: {
                  orderId,
                  ...result
               }
            }, { session });

            return result;
         }
      );

      inventoryReservationsTotal.inc({ status: 'success', reason: '' });

      logger.info('Stock reserved', result, {orderId});

      return result;
   }

   // dlq ({ attempt, originalSubject }) is passed when retries are exhausted:
   // the DLQ event is then saved together with the failure.
   async function failReservation(orderId, err, dlq){
      await mongoRetryWithTransaction(async (session) => {
            
         await OrderProcessingState.findOneAndUpdate(
            { orderId },
            { status: 'failed' },
            { session }
         );

         await outboxRepository.create({
            eventId: crypto.randomUUID(),
            eventType: 'inventory.reservation.failed',
            orderId,
            payload: { orderId, reason: err.message }
         }, { session });

         if (dlq) {
            await outboxRepository.create({
               eventId: crypto.randomUUID(),
               eventType: 'inventory.dlq',
               orderId,
               payload: {
                  orderId,
                  reason: err.message,
                  attempt: dlq.attempt,
                  timestamp: Date.now(),
                  originalSubject: dlq.originalSubject
               }
            }, { session });
         }

      });

      // Outside the transaction, which may be retried.
      inventoryReservationsTotal.inc({ status: 'failed', reason: err.name });
   }

   // An invalid order.created never reaches the database: only count it.
   function recordInvalidPayload() {
      inventoryReservationsTotal.inc({ status: 'failed', reason: 'InvalidPayload' });
   }

   async function releaseItems(orderId, items) {
      for (const { itemId, quantity } of items) {
         if (!itemId || quantity < 1) {
            throw new ValidationError(`Invalid item entry: ${itemId}`);
         }
      }

      try {
         await mongoRetryWithTransaction(async (session) => {

            await OrderProcessingState.findOneAndUpdate(
               { orderId },
               { status: 'cancelled' },
               { session }
            );

            // Restore the stock.
            for (const { itemId, quantity } of items) {   
               
               const item = await Item
                  .findById(itemId)
                  .session(session);
               
               if (!item) 
                  throw new NotFoundError('Item', itemId);
               
               item.stock += quantity;
               
               await item.save({ session });
            }

            await outboxRepository.create({
               eventId: crypto.randomUUID(),
               eventType: 'inventory.released',
               orderId,
               payload: { orderId }
            }, { session });

         });

         inventoryReleasesTotal.inc({ status: 'success', reason: '' });

         logger.info('Inventory released', {orderId});

      } catch (err) {
         inventoryReleasesTotal.inc({ status: 'failed', reason: err.name });

         logger.warn('Inventory Release failed', {
            orderId,
            error: err.message
         });

         throw err;
      }
   }

   // aggiorna stock manualmente (utile per test)
   async function updateItemStock(id, stock) {
      const item = await Item.findByIdAndUpdate(id, { stock }, { returnDocument: 'after' });
      if (!item) throw new NotFoundError('Item', id);
      logger.info('Stock updated', { itemId: item._id, newStock: item.stock });
      return item;
   }

   async function isProcessed(orderId) {
      const record = await OrderProcessingState.findOne({ orderId });
      return record?.status === 'done' || record?.status === 'failed' || record?.status === 'cancelled';
   }

   async function markProcessing(orderId) {
      try {
         await OrderProcessingState.create({ orderId, status: 'processing' });
         logger.debug('Order marked as processing', { orderId });
      } catch (err) {
         if (err.code === 11000) {
            // duplicate key — another pod has already taken this order
            throw new AlreadyProcessingError(orderId);
         }
         throw err;
      }
   }

   async function resetProcessing(orderId) {
      await OrderProcessingState.deleteOne({ orderId });
   }

   async function getStatus(orderId) {
      const record = await OrderProcessingState.findOne({ orderId });
      return record.status
   }

   return {
      listItems,
      getItem,
      isProcessed,
      markProcessing,
      reserveItems,
      failReservation,
      releaseItems,
      updateItemStock,
      recordInvalidPayload,
      resetProcessing,
      getStatus
   };

}

module.exports = createInventoryService;
