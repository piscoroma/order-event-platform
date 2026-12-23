const mongoose = require('mongoose');

const Item = require('../../src/models/item.model');
const OrderProcessingState = require('../../src/models/order-processing-state.model');
const OutboxEvent = require('../../src/models/outbox-event.model');
const createOutboxRepository = require('../../src/repositories/outbox.repository');
const createInventoryService = require('../../src/services/inventory.service');
const { NotFoundError, InsufficientStockError, ValidationError, AlreadyProcessingError } = require('../../src/errors/inventory.errors');
const { mockLogger } = require('../utils/mock_logger')

const mockInventoryMetrics = {
   inventoryReservationsTotal: { inc: jest.fn() },
   inventoryReleasesTotal: { inc: jest.fn() },
};

const inventoryService = createInventoryService({ 
   logger: mockLogger,
   inventoryMetrics: mockInventoryMetrics,
   outboxRepository: createOutboxRepository(),
});

// marks the order as processing and reserves the items
async function reserve(items, orderId = 'order-1') {
   await inventoryService.markProcessing(orderId);
   return inventoryService.reserveItems(orderId, items);
}

const createItem = (stock = 10) => 
   Item.create({ _id: 'item-1', name: 'Widget', stock, price: 5 });

const stockOf = async (id = 'item-1') => (await Item.findById(id)).stock;

const eventTypes = async (orderId) => 
   (await OutboxEvent.find({ orderId })).map((e) => e.eventType).sort();

// the unique index on orderId prevents two consumers from taking an order
beforeAll(async () => {
   await Promise.all([
      Item.init(), OrderProcessingState.init(), OutboxEvent.init()
   ]);
});

beforeEach(() => jest.clearAllMocks());

describe('reserveItems', () => {

   test('update stock after reservation', async () => {
      const item = await Item.create({
         _id: new mongoose.Types.ObjectId(),
         name: 'Widget',
         stock: 10,
         price: 5,
      });

      const result = await reserve([
         { itemId: item._id, quantity: 3 }
      ]);

      expect(result.totalAmount).toBe(15);
      expect(result.reserved[0].quantity).toBe(3);

      const updated = await Item.findById(item._id);
      expect(updated.stock).toBe(7); //check directly on mongo
   });

   test('raise InsufficientStockError if stock is not enough', async () => {
      const item = await Item.create({
         _id: new mongoose.Types.ObjectId(),
         name: 'Widget',
         stock: 1,
         price: 5,
      });

      await expect(
         reserve([{ itemId: item._id, quantity: 5 }])
      ).rejects.toThrow(InsufficientStockError);

      const unchanged = await Item.findById(item._id);
      expect(unchanged.stock).toBe(1); // verify that rollback worked
   });

   test('raise ValidationError if quantity is < 1', async () => {
      const item = await Item.create({
         _id: new mongoose.Types.ObjectId(),
         name: 'Widget',
         stock: 1,
         price: 5,
      });

      await expect(
         reserve([{ itemId: item._id, quantity: -1 }])
      ).rejects.toThrow(ValidationError);

      const unchanged = await Item.findById(item._id);
      expect(unchanged.stock).toBe(1); // verify that rollback worked
   });

   test('raise ValidationError if itemId is not passed', async () => {
      const item = await Item.create({
         _id: new mongoose.Types.ObjectId(),
         name: 'Widget',
         stock: 1,
         price: 5,
      });

      await expect(
         reserve([{ quantity: 5 }])
      ).rejects.toThrow(ValidationError);

      const unchanged = await Item.findById(item._id);
      expect(unchanged.stock).toBe(1); // verify that rollback worked
   });

   test('raise NotFoundError if item is not found', async () => {
      const item = await Item.create({
         _id: new mongoose.Types.ObjectId(),
         name: 'Widget',
         stock: 1,
         price: 5,
      });

      const fakeItemId = item._id + "_fake"
      await expect(
         reserve([{ itemId: fakeItemId, quantity: 5 }])
      ).rejects.toThrow(NotFoundError);

      const unchanged = await Item.findById(item._id);
      expect(unchanged.stock).toBe(1); // verify that rollback worked
   });

});

describe('releaseItems', () => {

   test('update stock after order cancelled', async () => {
      const item = await Item.create({
         _id: new mongoose.Types.ObjectId(),
         name: 'Widget',
         stock: 10,
         price: 5,
      });
      let updated;

      await reserve([
         { itemId: item._id, quantity: 3 }
      ]);
      updated = await Item.findById(item._id);
      expect(updated.stock).toBe(7);

      await inventoryService.releaseItems('order-1', [
         { itemId: item._id, quantity: 3 }
      ]);
      updated = await Item.findById(item._id);
      expect(updated.stock).toBe(10);
   });

   test('raise NotFoundError if item is not found', async () => {
      const item = await Item.create({
         _id: new mongoose.Types.ObjectId(),
         name: 'Widget',
         stock: 10,
         price: 5,
      });
      let updated;

      await reserve([
         { itemId: item._id, quantity: 3 }
      ]);
      updated = await Item.findById(item._id);
      expect(updated.stock).toBe(7);

      const fakeItemId = item._id + "_fake"
      await expect(
         inventoryService.releaseItems('order-1', [{ itemId: fakeItemId, quantity: 3 }])
      ).rejects.toThrow(NotFoundError);

      const unchanged = await Item.findById(item._id);
      expect(unchanged.stock).toBe(7); // verify that rollback worked
   });

   test('raise ValidationError if quantity is < 1', async () => {
      const item = await Item.create({
         _id: new mongoose.Types.ObjectId(),
         name: 'Widget',
         stock: 10,
         price: 5,
      });
      let updated;

      await reserve([
         { itemId: item._id, quantity: 3 }
      ]);
      updated = await Item.findById(item._id);
      expect(updated.stock).toBe(7);

      await expect(
         inventoryService.releaseItems('order-1', [{ itemId: item._id, quantity: -1 }])
      ).rejects.toThrow(ValidationError);

      const unchanged = await Item.findById(item._id);
      expect(unchanged.stock).toBe(7); // verify that rollback worked
   });

   test('raise ValidationError if itemId is not passed', async () => {
      const item = await Item.create({
         _id: new mongoose.Types.ObjectId(),
         name: 'Widget',
         stock: 10,
         price: 5,
      });
      let updated;

      await reserve([
         { itemId: item._id, quantity: 3 }
      ]);
      updated = await Item.findById(item._id);
      expect(updated.stock).toBe(7);

      await expect(
         inventoryService.releaseItems('order-1', [{ itemId: item._id, quantity: -1 }])
      ).rejects.toThrow(ValidationError);
      
      const unchanged = await Item.findById(item._id);
      expect(unchanged.stock).toBe(7); // verify that rollback worked
   });

});

describe('idempotency', () => {

   test('return false if order does not exist', async () => {
      expect(await inventoryService.isProcessed('order-999')).toBe(false);
   });

   test('raise AlreadyProcessingError on a second markProcessing', async () => {
      await inventoryService.markProcessing('order-1');

      await expect(
         inventoryService.markProcessing('order-1')
      ).rejects.toThrow(AlreadyProcessingError);
      expect(await inventoryService.isProcessed('order-1')).toBe(false);
   });

   test('a reserved order is processed', async () => {
      await createItem();
      await reserve([{ itemId: 'item-1', quantity: 1 }]);

      expect(await inventoryService.isProcessed('order-1')).toBe(true);
   });

});

describe('outbox events and metrics', () => {

   const items = [{ itemId: 'item-1', quantity: 3 }];

   test('a reservation and its release save one event each', async () => {
      await createItem();
      await reserve(items);
      await inventoryService.releaseItems('order-1', items);

      expect(await stockOf()).toBe(10);
      expect(await eventTypes('order-1'))
         .toEqual(['inventory.released', 'inventory.reserved']);
      expect(mockInventoryMetrics.inventoryReleasesTotal.inc.mock.calls)
         .toEqual([[{ status: 'success', reason: '' }]]);
   });

   test('a failure with dlq saves both events', async () => {
      await inventoryService.markProcessing('order-1');

      await inventoryService.failReservation(
         'order-1', new Error('boom'),
         { attempt: 3, originalSubject: 'order.created' }
      );

      expect(await eventTypes('order-1'))
         .toEqual(['inventory.dlq', 'inventory.reservation.failed']);
      const dlq = await OutboxEvent.findOne({ eventType: 'inventory.dlq' });
      expect(dlq.payload).toMatchObject(
         { reason: 'boom', attempt: 3, originalSubject: 'order.created' }
      );
      expect(await inventoryService.getStatus('order-1')).toBe('failed');
   });

   test('count an invalid payload as a failed reservation', () => {
      inventoryService.recordInvalidPayload();

      expect(mockInventoryMetrics.inventoryReservationsTotal.inc)
         .toHaveBeenCalledWith({ status: 'failed', reason: 'InvalidPayload' });
   });

});
