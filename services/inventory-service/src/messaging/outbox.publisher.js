const { buildHeaders } = require('@order-event-platform/shared/messaging/consumer.utils');
const { runWithContext } = require('@order-event-platform/shared/observability/context_storage');

const POLL_INTERVAL_MS = 1000;
const LOCK_MS = 30_000;

function createOutboxPublisher({ natsClient, outboxRepository, logger }) {

   let timer = null;
   let inFlight = null;
   let stopped = false;

   // Publishes every available event. Delivery is at-least-once.
   async function publishPending() {
      const js = natsClient.getJs();
      let event;

      while (!stopped && (event = await outboxRepository.claimNext(LOCK_MS))) {
         const { eventId, eventType, orderId, payload, correlationId } = event;

         await runWithContext({ correlationId }, () =>
            js.publish(eventType, JSON.stringify(payload), {
               // lets JetStream discard duplicates
               msgID: eventId,
               headers: buildHeaders()
            })
         );
         await outboxRepository.markPublished(eventId);

         logger.info('Outbox event published', { eventType, orderId });
      }
   }

   async function poll() {
      try {
         await publishPending();
      } catch (err) {
         // The event stays unpublished and is retried when its lock expires.
         logger.error('Outbox publishing failed', { error: err.message });
      }

      if (!stopped) {
         timer = setTimeout(run, POLL_INTERVAL_MS);
      }
   }

   function run() {
      inFlight = poll();
   }

   function start() {
      stopped = false;
      run();
      logger.info('Outbox publisher started');
   }

   async function stop() {
      stopped = true;
      clearTimeout(timer);
      await inFlight;
   }

   return { start, stop, publishPending };
}

module.exports = createOutboxPublisher;
