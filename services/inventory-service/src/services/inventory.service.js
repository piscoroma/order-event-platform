const { NotFoundError, ValidationError } = require('@order-event-platform/shared/errors/base.errors');

const Item = require('../models/item.model');
const OrderProcessingState = require('../models/order-processing-state.model');
const { InsufficientStockError, LeaseLostError } = require('../errors/inventory.errors');
const { mongoRetryWithTransaction } = require('../mongo/mongo-retry');

const PROCESSING_LEASE_MS = 30_000;
const STUCK_BATCH_SIZE = 100;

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

   // Returns { outcome, lockedAt, failures }. The last two are set only when
   // acquired. lockedAt proves the ownership of the lease in the following writes.
   // outcome:
   //  'acquired' -> this consumer owns the lease and must process the order
   //  'done'     -> the order reached a final state, nothing left to do
   //  'busy'     -> another consumer may own the lease, retry later
   async function tryStartProcessing(orderId){
      // First attempt: create the processing state.
      const lockedAt = new Date();

      try {
         await OrderProcessingState.create({
            orderId,
            status: 'processing',
            lockedAt
         });

         return { outcome: 'acquired', lockedAt, failures: 0 };

      } catch (err) {
         // 11000 is the mongo code for duplicate key: the processing
         // state already exists. Any other error is raised.
         if (err.code !== 11000) {
            throw err;
         }
      }

      const state = await OrderProcessingState.findOne({ orderId });

      if (!state) {
         // The document disappeared between the operations.
         return { outcome: 'busy' };
      }

      if (state.status !== 'processing') {
         return { outcome: 'done' };
      }

      // Atomically acquire the lease, only if expired.
      // { lockedAt: null } also matches documents without the field.
      const newLockedAt = new Date();
      const updated = await OrderProcessingState.findOneAndUpdate(
         {
            orderId,
            status: 'processing',
            $or: [
               { lockedAt: null },
               { lockedAt: { $lte: new Date(Date.now() - PROCESSING_LEASE_MS) } }
            ]
         },
         { $set: { lockedAt: newLockedAt } },
         { returnDocument: 'after' }
      );

      return updated
         ? { 
            outcome: 'acquired', 
            lockedAt: newLockedAt, 
            failures: updated.failures ?? 0 
         }
         : { outcome: 'busy' };
   }

   // Moves the order to a final state only if the caller still owns the lease.
   // Throwing aborts the whole transaction.
   async function closeProcessing(orderId, lockedAt, status, session) {
      const owned = await OrderProcessingState.findOneAndUpdate(
         { orderId, status: 'processing', lockedAt },
         { status },
         { session }
      );

      if (!owned) {
         throw new LeaseLostError(orderId);
      }
   }

   async function reserveItems(orderId, lockedAt, items) {
      for (const { itemId, quantity } of items) {
         if (!itemId || quantity < 1) {
            throw new ValidationError(`Invalid item entry: ${itemId}`);
         }
      }
      
      const result = await mongoRetryWithTransaction(
         async (session) => {

            await closeProcessing(orderId, lockedAt, 'done', session);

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

            await OrderProcessingState.updateOne(
               { orderId },
               { reservedItems: reserved.map(
                  ({ itemId, quantity }) => ({ itemId, quantity })
               ) },
               { session }
            );

            const result = {
               reserved,
               totalAmount: Math.round(totalAmount * 100) / 100
            }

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
   async function failReservation(orderId, lockedAt, err, dlq){
      await mongoRetryWithTransaction(async (session) => {
            
         await closeProcessing(orderId, lockedAt, 'failed', session);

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

   // Fails the orders left in processing and not touched for olderThanMs.
   async function failStuckOrders(olderThanMs) {
      const stuck = await OrderProcessingState
         .find({
            status: 'processing',
            updatedAt: { $lte: new Date(Date.now() - olderThanMs) }
         })
         .sort({ updatedAt: 1 })
         .limit(STUCK_BATCH_SIZE);

      const reason = new Error('Processing timed out');
      reason.name = 'ProcessingTimeoutError';

      for (const { orderId, lockedAt } of stuck) {
         try {
            // Fails only if nobody has acquired the order in the meantime.
            await failReservation(orderId, lockedAt ?? null, reason);
            logger.warn('Stuck order marked as failed', { orderId });
         } catch (err) {
            if (!(err instanceof LeaseLostError)) {
               logger.error('Unable to fail stuck order', 
                  { orderId, error: err.message }
               );
            }
         }
      }
   }

   // An invalid order.created never reaches the database: only count it.
   function recordInvalidPayload() {
      inventoryReservationsTotal.inc({ status: 'failed', reason: 'InvalidPayload' });
   }

   // Releases what was reserved for the order. eventItems is used only for the
   // orders reserved before the reserved items were saved.
   async function releaseItems(orderId, eventItems) {
      try {
         const released = await mongoRetryWithTransaction(async (session) => {

            // Atomically claim the release operation.
            // Avoid race condition between two consumer that
            // try to elaborate simultaneously the same 
            // `order.cancelled` event
            const state = await OrderProcessingState.findOneAndUpdate(
               {
                  orderId,
                  status: 'done'
               },
               {
                  $set: { status: 'cancelled' }
               },
               {
                  session,
                  returnDocument: 'after'
               }
            );

            // Already cancelled: release was already completed.
            if (!state) {
               const currentState = await OrderProcessingState
                  .findOne({ orderId })
                  .session(session);

               if (currentState?.status === 'cancelled') {
                  return false;
               }

               throw new ValidationError(
                  `Cannot release order ${orderId} from state ${currentState?.status}`
               );
            }

            let items = state.reservedItems;

            if (!items?.length) {
               logger.warn('No reserved items saved, using the event ones', 
                  { orderId }
               );

               for (const { itemId, quantity } of eventItems) {
                  if (!itemId || quantity < 1) {
                     throw new ValidationError(`Invalid item entry: ${itemId}`);
                  }
               }
               items = eventItems;
            }

            // Only the done -> cancelled transition restores the stock.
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

            return true;

         });

         // Already released by a previous delivery: nothing to count.
         if (!released) return;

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

   // Placeholder for a cancellation processed before its order.created, which
   // will then be skipped. A duplicate key error means the order has just
   // been created: the message must be retried.
   async function markCancelledBeforeCreation(orderId) {
      await OrderProcessingState.create({ orderId, status: 'cancelled' });
   }

   // Records a temporary failure and releases the lease, only if the caller
   // still owns it.
   async function resetProcessing(orderId, lockedAt) {
      await OrderProcessingState.updateOne(
         { orderId, status: 'processing', lockedAt },
         { $set: { lockedAt: null }, $inc: { failures: 1 } }
      );
   }

   async function getStatus(orderId) {
      const record = await OrderProcessingState.findOne({ orderId });
      return record?.status
   }

   return {
      listItems,
      getItem,
      tryStartProcessing,
      reserveItems,
      failReservation,
      failStuckOrders,
      releaseItems,
      updateItemStock,
      markCancelledBeforeCreation,
      recordInvalidPayload,
      resetProcessing,
      getStatus
   };

}

module.exports = createInventoryService;
