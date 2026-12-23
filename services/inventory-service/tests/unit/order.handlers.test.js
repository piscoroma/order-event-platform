const { createOrderCreatedHandler } = require('../../src/messaging/order.created.handler');
const { createOrderCancelledHandler } = require('../../src/messaging/order.cancelled.handler');
const { LeaseLostError } = require('../../src/errors/inventory.errors');
const { mockLogger } = require('../utils/mock_logger');

const items = [{ itemId: 'item-1', quantity: 1 }];
const lockedAt = new Date();

const createMsg = (deliveryCount = 1) => ({
   subject: 'order.created',
   info: { deliveryCount },
   ack: jest.fn(),
   nak: jest.fn()
});

function setup({ outcome = 'acquired', failures = 0 } = {}) {
   const inventoryService = {
      tryStartProcessing: jest.fn().mockResolvedValue({ outcome, lockedAt, failures }),
      reserveItems: jest.fn().mockResolvedValue(),
      failReservation: jest.fn().mockResolvedValue(),
      resetProcessing: jest.fn().mockResolvedValue(),
      recordInvalidPayload: jest.fn(),
      getStatus: jest.fn(),
      markCancelledBeforeCreation: jest.fn().mockResolvedValue(),
      releaseItems: jest.fn().mockResolvedValue()
   };
   const js = { publish: jest.fn().mockResolvedValue() };
   const deps = { js, inventoryService, logger: mockLogger };

   return { 
      js, 
      inventoryService, 
      created: createOrderCreatedHandler(deps),
      cancelled: createOrderCancelledHandler(deps)
   };
}

const timeout = () => Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });

describe('order.created handler', () => {

   test('ack an order already processed', async () => {
      const { created, inventoryService } = setup({ outcome: 'done' });
      const msg = createMsg();

      await created.handle(msg, { orderId: 'o1', items });

      expect(msg.ack).toHaveBeenCalled();
      expect(inventoryService.reserveItems).not.toHaveBeenCalled();
   });

   test('nak a busy order', async () => {
      const { created, inventoryService } = setup({ outcome: 'busy' });
      const msg = createMsg();

      await created.handle(msg, { orderId: 'o1', items });

      expect(msg.nak).toHaveBeenCalledWith(30_000);
      expect(msg.ack).not.toHaveBeenCalled();
      expect(inventoryService.reserveItems).not.toHaveBeenCalled();
   });

   test('only nak when the lease is lost', async () => {
      const { created, inventoryService } = setup();
      inventoryService.reserveItems.mockRejectedValue(new LeaseLostError('o1'));
      const msg = createMsg();

      await created.handle(msg, { orderId: 'o1', items });

      expect(msg.nak).toHaveBeenCalledWith(30_000);
      expect(inventoryService.failReservation).not.toHaveBeenCalled();
      expect(inventoryService.resetProcessing).not.toHaveBeenCalled();
   });

   test('retry a temporary error, whatever the delivery count', async () => {
      const { created, inventoryService } = setup({ failures: 1 });
      inventoryService.reserveItems.mockRejectedValue(timeout());
      const msg = createMsg(9);

      await created.handle(msg, { orderId: 'o1', items });

      expect(inventoryService.resetProcessing).toHaveBeenCalledWith('o1', lockedAt);
      expect(inventoryService.failReservation).not.toHaveBeenCalled();
      expect(msg.nak).toHaveBeenCalledWith(4000);
   });

   test.each([
      'MongoNetworkError', 'MongooseServerSelectionError', 'MongoServerError', 'Error'
   ])('retry an error of type %s', async (name) => {
      const { created, inventoryService } = setup();
      inventoryService.reserveItems.mockRejectedValue(
         Object.assign(new Error('unavailable'), { name })
      );
      const msg = createMsg();

      await created.handle(msg, { orderId: 'o1', items });

      expect(msg.nak).toHaveBeenCalledWith(2000);
      expect(inventoryService.failReservation).not.toHaveBeenCalled();
   });

   test.each([
      'InsufficientStockError', 'NotFoundError', 'ValidationError', 'CastError'
   ])('fail at once on %s', async (name) => {
      const { created, inventoryService } = setup();
      inventoryService.reserveItems.mockRejectedValue(
         Object.assign(new Error('refused'), { name })
      );
      const msg = createMsg();

      await created.handle(msg, { orderId: 'o1', items });

      expect(inventoryService.failReservation).toHaveBeenCalledWith(
         'o1', lockedAt, expect.any(Error)
      );
      expect(msg.ack).toHaveBeenCalled();
   });

   test('send to DLQ at the fifth failure', async () => {
      const { created, inventoryService } = setup({ failures: 4 });
      inventoryService.reserveItems.mockRejectedValue(timeout());
      const msg = createMsg();

      await created.handle(msg, { orderId: 'o1', items });

      expect(inventoryService.failReservation).toHaveBeenCalledWith(
         'o1', lockedAt, expect.any(Error),
         { attempt: 5, originalSubject: 'order.created' }
      );
      expect(msg.ack).toHaveBeenCalled();
   });

   test.each([null, {}, { orderId: 'o1', items: [] }])(
      'discard the invalid payload %p', 
      async (payload) => {
         const { created, inventoryService, js } = setup();
         const msg = createMsg();

         await created.handle(msg, payload);

         expect(js.publish).toHaveBeenCalled();
         expect(inventoryService.recordInvalidPayload).toHaveBeenCalled();
         expect(msg.ack).toHaveBeenCalled();
      }
   );

});

describe('order.cancelled handler', () => {

   test.each(['failed', 'cancelled'])('ack an order %s', async (status) => {
      const { cancelled, inventoryService } = setup();
      inventoryService.getStatus.mockResolvedValue(status);
      const msg = createMsg();

      await cancelled.handle(msg, { orderId: 'o1', items });

      expect(msg.ack).toHaveBeenCalled();
      expect(inventoryService.releaseItems).not.toHaveBeenCalled();
   });

   test('mark as cancelled an order not yet created', async () => {
      const { cancelled, inventoryService } = setup();
      const msg = createMsg();

      await cancelled.handle(msg, { orderId: 'o1', items });

      expect(inventoryService.markCancelledBeforeCreation).toHaveBeenCalledWith('o1');
      expect(msg.ack).toHaveBeenCalled();
   });

   test('retry later an order still processing', async () => {
      const { cancelled, inventoryService } = setup();
      inventoryService.getStatus.mockResolvedValue('processing');
      const msg = createMsg();

      await cancelled.handle(msg, { orderId: 'o1', items });

      expect(msg.nak).toHaveBeenCalledWith(30_000);
      expect(msg.ack).not.toHaveBeenCalled();
   });

   test('release the items of an order done', async () => {
      const { cancelled, inventoryService } = setup();
      inventoryService.getStatus.mockResolvedValue('done');
      const msg = createMsg();

      await cancelled.handle(msg, { orderId: 'o1', items });

      expect(inventoryService.releaseItems).toHaveBeenCalledWith('o1', items);
      expect(msg.ack).toHaveBeenCalled();
   });

});
