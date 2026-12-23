const { getContext } = require('@order-event-platform/shared/observability/context_storage');

const OutboxEvent = require('../models/outbox-event.model');

function createOutboxRepository() {

   async function create(event, { session } = {}) {
      // Model.create requires an array when a session is passed.
      await OutboxEvent.create(
         [{ ...event, correlationId: getContext()?.correlationId }],
         { session }
      );
   }

   // Atomically locks the oldest publishable event. Only the oldest
   // unpublished event of each order is publishable, so that the events of an
   // order are published in the order they were created.
   async function claimNext(lockMs) {
      while (true) {
         const now = new Date();
         const free = [
            { lockedUntil: null },
            { lockedUntil: { $lte: now } }
         ];

         const [candidate] = await OutboxEvent.aggregate([
            { $match: { publishedAt: null } },
            { $sort: { createdAt: 1, _id: 1 } },
            { $group: { _id: '$orderId', head: { $first: '$$ROOT' } } },
            { $replaceRoot: { newRoot: '$head' } },
            { $match: { $or: free } },
            { $sort: { createdAt: 1, _id: 1 } },
            { $limit: 1 }
         ]).allowDiskUse(true);

         if (!candidate) {
            return null;
         }

         const claimed = await OutboxEvent.findOneAndUpdate(
            { _id: candidate._id, publishedAt: null, $or: free },
            { $set: { lockedUntil: new Date(now.getTime() + lockMs) } },
            { returnDocument: 'after' }
         ).lean();

         // null: another instance claimed it first, look for the next one
         if (claimed) {
            return claimed;
         }
      }
   }

   async function markPublished(eventId) {
      await OutboxEvent.updateOne(
         { eventId },
         { $set: { publishedAt: new Date() } }
      );
   }

   return { create, claimNext, markPublished };
}

module.exports = createOutboxRepository;
