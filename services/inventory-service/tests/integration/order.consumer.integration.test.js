const createNatsClient = require('@order-event-platform/shared/messaging/nats');
const createOrderConsumer = require('../../src/messaging/order.consumer');
const createOutboxPublisher = require('../../src/messaging/outbox.publisher');
const { startNatsContainer } = require('../utils/nats_testcontainer');
const { mockLogger } = require('../utils/mock_logger');
const { waitFor } = require('../utils/wait_for');
const { InsufficientStockError } = require('../../src/errors/inventory.errors');

describe('orderConsumer (integration)', () => {
   let container, url, natsClient, inventoryService, natsMetrics, consumer;

   beforeAll(async () => {
      ({ container, url } = await startNatsContainer());
      natsClient = createNatsClient({ logger: mockLogger, configNats: { natsUrl: url } });
      await natsClient.connect();

      // ORDERS deve esistere PRIMA di consumer.start(), altrimenti lancia
      await natsClient.getJsm().streams.add({
         name: 'ORDERS',
         subjects: ['order.*'],
      });
   }, 30000);

   afterAll(async () => {
      await natsClient.close();
      await container.stop();
   });

   beforeEach(async () => {
      jest.clearAllMocks();

      inventoryService = {
         tryStartProcessing: jest.fn().mockResolvedValue(
            { outcome: 'acquired', lockedAt: new Date(), failures: 0 }
         ),
         reserveItems: jest.fn().mockResolvedValue(),
         failReservation: jest.fn().mockResolvedValue(),
         resetProcessing: jest.fn().mockResolvedValue(),
         recordInvalidPayload: jest.fn(),
         getStatus: jest.fn(),
         markCancelledBeforeCreation: jest.fn().mockResolvedValue(),
         releaseItems: jest.fn().mockResolvedValue(),
      };

      natsMetrics = {
         natsMessagesReceivedTotal: { inc: jest.fn() },
         natsMessagesProcessedTotal: { inc: jest.fn() },
         natsMessageProcessingDuration: { observe: jest.fn() },
      };

      consumer = createOrderConsumer(
         { natsClient, inventoryService, logger: mockLogger, natsMetrics }
      );
      await consumer.start();
   }, 15000);

   afterEach(async () => {
      await consumer.stop();
      const jsm = natsClient.getJsm();
      try { await jsm.consumers.delete('ORDERS', 'inventory-service'); } catch { /* consumer already missing, ignore it */}
      try { await jsm.streams.purge('ORDERS'); } catch { { /* stream already missing, ignore it */}}
      try { await jsm.streams.purge('INVENTORY'); } catch { { /* stream already missing, ignore it */}}
   });

   test('order.created valid: reserve item and the order is processed', async () => {
      await natsClient.getJs().publish(
         'order.created',
         JSON.stringify({ orderId: 'ord-1', items: [{ sku: 'A', qty: 2 }] })
      );

      await waitFor(() => inventoryService.reserveItems.mock.calls.length > 0);

      expect(inventoryService.reserveItems).toHaveBeenCalledWith(
         'ord-1', expect.any(Date), [{ sku: 'A', qty: 2 }]
      );
   });

   test('order.created with an invalid payload: publish on inventory.reservation.failed without calling inventoryService', async () => {
      const jsm = natsClient.getJsm();
      const consumerInfo = await jsm.consumers.add('INVENTORY', {
         durable_name: 'test-watcher-invalid',
         filter_subject: 'inventory.reservation.failed',
         ack_policy: 'explicit',
      });
      const watcher = await natsClient.getJs().consumers.get(
         'INVENTORY', 'test-watcher-invalid'
      );

      await natsClient.getJs().publish(
         'order.created',
         JSON.stringify({ orderId: 'ord-2', items: [] }) // empty items -> invalid
      );

      const msgs = await watcher.fetch({ max_messages: 1, expires: 3000 });
      let received = null;
      for await (const m of msgs) {
         received = m.json();
         m.ack();
      }

      expect(received).toMatchObject({ reason: 'Invalid Payload' });
      expect(inventoryService.reserveItems).not.toHaveBeenCalled();
   });

   test('order.cancelled with status "done": release the items', async () => {
      inventoryService.getStatus.mockResolvedValue('done');

      await natsClient.getJs().publish(
         'order.cancelled',
         JSON.stringify({ orderId: 'ord-3', items: [{ sku: 'B', qty: 1 }] })
      );

      await waitFor(() => inventoryService.releaseItems.mock.calls.length > 0);

      expect(inventoryService.releaseItems).toHaveBeenCalledWith(
         'ord-3', [{ sku: 'B', qty: 1 }]
      );
   });

   test('order.created with non-retryable error: missing nak, mark as failed', async () => {
      inventoryService.reserveItems.mockRejectedValue(new InsufficientStockError('C', 2, 1));

      await natsClient.getJs().publish(
         'order.created',
         JSON.stringify({ orderId: 'ord-4', items: [{ sku: 'C', qty: 1 }] })
      );

      await waitFor(() => inventoryService.failReservation.mock.calls.length > 0);

      expect(inventoryService.failReservation).toHaveBeenCalledWith(
         'ord-4', expect.any(Date), expect.any(Error)
      );
   });

   test('outbox publisher: publish on JetStream and discard duplicates', async () => {
      const event = {
         eventId: 'evt-1', eventType: 'inventory.reserved',
         orderId: 'ord-5', payload: { orderId: 'ord-5' }
      };
      // the same event claimed twice, as after a crash before markPublished
      const outboxRepository = {
         claimNext: jest.fn()
            .mockResolvedValueOnce(event)
            .mockResolvedValueOnce(event)
            .mockResolvedValue(null),
         markPublished: jest.fn().mockResolvedValue(),
      };
      const publisher = createOutboxPublisher(
         { natsClient, outboxRepository, logger: mockLogger }
      );

      await publisher.publishPending();

      const info = await natsClient.getJsm().streams.info('INVENTORY');
      expect(info.state.messages).toBe(1);
      expect(outboxRepository.markPublished).toHaveBeenCalledWith('evt-1');
   });
});
