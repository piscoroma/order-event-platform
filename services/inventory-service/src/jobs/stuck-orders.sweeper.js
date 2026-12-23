const SWEEP_INTERVAL_MS = 60_000;
// Longer than the time JetStream needs to use up all the deliveries.
const STUCK_AFTER_MS = 15 * 60_000;

function createStuckOrdersSweeper({ inventoryService, logger }) {

   let timer = null;
   let inFlight = null;
   let stopped = false;

   async function sweep() {
      try {
         await inventoryService.failStuckOrders(STUCK_AFTER_MS);
      } catch (err) {
         logger.error('Stuck orders sweep failed', { error: err.message });
      }

      if (!stopped) {
         timer = setTimeout(run, SWEEP_INTERVAL_MS);
      }
   }

   function run() {
      inFlight = sweep();
   }

   function start() {
      stopped = false;
      run();
      logger.info('Stuck orders sweeper started');
   }

   async function stop() {
      stopped = true;
      clearTimeout(timer);
      await inFlight;
   }

   return { start, stop };
}

module.exports = createStuckOrdersSweeper;
