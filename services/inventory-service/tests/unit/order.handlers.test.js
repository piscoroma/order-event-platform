const { createOrderCreatedHandler } = require('../../src/messaging/order.created.handler');
const { createOrderCancelledHandler } = require('../../src/messaging/order.cancelled.handler');
const { AlreadyProcessingError } = require('../../src/errors/inventory.errors');
const { mockLogger } = require('../utils/mock_logger');

const items = [{ itemId: 'item-1', quantity: 1 }];

const createMsg = (deliveryCount = 1) => ({
   subject: 'order.created',
   info: { deliveryCount },
   ack: jest.fn(),
   nak: jest.fn()
});

function setup() {
   const inventoryService = {
      isProcessed: jest.fn().mockResolvedValue(false),
      markProcessing: jest.fn().mockResolvedValue(),
      reserveItems: jest.fn().mockResolvedValue(),
      failReservation: jest.fn().mockResolvedValue(),
      resetProcessing: jest.fn().mockResolvedValue(),
      recordInvalidPayload: jest.fn(),
      getStatus: jest.fn(),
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
      const { created, inventoryService } = setup();
      inventoryService.isProcessed.mockResolvedValue(true);
      const msg = createMsg();

      await created.handle(msg, { orderId: 'o1', items });

      expect(msg.ack).toHaveBeenCalled();
      expect(inventoryService.reserveItems).not.toHaveBeenCalled();
   });

   test('ack an order taken by another consumer', async () => {
      const { created, inventoryService } = setup();
      inventoryService.markProcessing.mockRejectedValue(new AlreadyProcessingError('o1'));
      const msg = createMsg();

      await created.handle(msg, { orderId: 'o1', items });

      expect(msg.ack).toHaveBeenCalled();
      expect(inventoryService.reserveItems).not.toHaveBeenCalled();
   });

   test('retry a temporary error', async () => {
      const { created, inventoryService } = setup();
      inventoryService.reserveItems.mockRejectedValue(timeout());
      const msg = createMsg(2);

      await created.handle(msg, { orderId: 'o1', items });

      expect(inventoryService.resetProcessing).toHaveBeenCalledWith('o1');
      expect(msg.nak).toHaveBeenCalledWith(4000);
   });

   test('send to DLQ at the third delivery', async () => {
      const { created, inventoryService } = setup();
      inventoryService.reserveItems.mockRejectedValue(timeout());
      const msg = createMsg(3);

      await created.handle(msg, { orderId: 'o1', items });

      expect(inventoryService.failReservation).toHaveBeenCalledWith(
         'o1', expect.any(Error),
         { attempt: 3, originalSubject: 'order.created' }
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

   test('release the items of an order done', async () => {
      const { cancelled, inventoryService } = setup();
      inventoryService.getStatus.mockResolvedValue('done');
      const msg = createMsg();

      await cancelled.handle(msg, { orderId: 'o1', items });

      expect(inventoryService.releaseItems).toHaveBeenCalledWith('o1', items);
      expect(msg.ack).toHaveBeenCalled();
   });

});
