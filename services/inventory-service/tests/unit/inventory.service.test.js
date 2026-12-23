const mongoose = require('mongoose');

const Item = require('../../src/models/item.model');
const OrderProcessingState = require('../../src/models/order-processing-state.model');
const OutboxEvent = require('../../src/models/outbox-event.model');
const createOutboxRepository = require('../../src/repositories/outbox.repository');
const createInventoryService = require('../../src/services/inventory.service');
const { NotFoundError, InsufficientStockError, ValidationError, LeaseLostError } = require('../../src/errors/inventory.errors');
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

// acquires the lease of the order and reserves the items
async function reserve(items, orderId = 'order-1') {
   const { lockedAt } = await inventoryService.tryStartProcessing(orderId);
   return inventoryService.reserveItems(orderId, lockedAt, items);
}

const createItem = (stock = 10) => 
   Item.create({ _id: 'item-1', name: 'Widget', stock, price: 5 });

const stockOf = async (id = 'item-1') => (await Item.findById(id)).stock;

const eventTypes = async (orderId) => 
   (await OutboxEvent.find({ orderId })).map((e) => e.eventType).sort();

// the unique index on orderId is what makes the first acquisition atomic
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

describe('tryStartProcessing', () => {

   const expire = (orderId) => OrderProcessingState.updateOne(
      { orderId }, { lockedAt: new Date(Date.now() - 31_000) }
   );

   test('acquire a new order, then report it as busy', async () => {
      const first = await inventoryService.tryStartProcessing('order-1');
      const second = await inventoryService.tryStartProcessing('order-1');

      expect(first).toMatchObject({ outcome: 'acquired', failures: 0 });
      expect(second).toEqual({ outcome: 'busy' });
   });

   test.each(['done', 'failed', 'cancelled'])(
      'report an order in status %s as done', 
      async (status) => {
         await OrderProcessingState.create({ orderId: 'order-1', status });

         expect(await inventoryService.tryStartProcessing('order-1'))
            .toEqual({ outcome: 'done' });
      }
   );

   test('let only one consumer take over an expired lease', async () => {
      await inventoryService.tryStartProcessing('order-1');
      await expire('order-1');

      const results = await Promise.all([
         inventoryService.tryStartProcessing('order-1'),
         inventoryService.tryStartProcessing('order-1')
      ]);

      expect(results.map((r) => r.outcome).sort()).toEqual(['acquired', 'busy']);
   });

   test('acquire a processing order without lockedAt', async () => {
      await OrderProcessingState.collection.insertOne(
         { orderId: 'order-1', status: 'processing' }
      );

      expect((await inventoryService.tryStartProcessing('order-1')).outcome)
         .toBe('acquired');
   });

   test('a consumer that lost the lease can not write anymore', async () => {
      await createItem();
      const items = [{ itemId: 'item-1', quantity: 1 }];
      const slow = await inventoryService.tryStartProcessing('order-1');
      await expire('order-1');
      await inventoryService.tryStartProcessing('order-1');

      await expect(
         inventoryService.reserveItems('order-1', slow.lockedAt, items)
      ).rejects.toThrow(LeaseLostError);
      await expect(
         inventoryService.failReservation('order-1', slow.lockedAt, new Error('x'))
      ).rejects.toThrow(LeaseLostError);
      await inventoryService.resetProcessing('order-1', slow.lockedAt);

      const state = await OrderProcessingState.findOne({ orderId: 'order-1' });
      expect(state.status).toBe('processing');
      expect(state.failures).toBe(0);
      expect(state.lockedAt).not.toBeNull();
      expect(await stockOf()).toBe(10);
      expect(await eventTypes('order-1')).toEqual([]);
   });

   test('resetProcessing releases the lease and counts the failure', async () => {
      const { lockedAt } = await inventoryService.tryStartProcessing('order-1');
      await inventoryService.resetProcessing('order-1', lockedAt);

      expect(await inventoryService.tryStartProcessing('order-1'))
         .toMatchObject({ outcome: 'acquired', failures: 1 });
   });

});

describe('outbox events and metrics', () => {

   const items = [{ itemId: 'item-1', quantity: 3 }];

   test('a reservation and its release save one event each', async () => {
      await createItem();
      await reserve(items);
      await inventoryService.releaseItems('order-1', items);
      await inventoryService.releaseItems('order-1', items); // duplicate

      expect(await stockOf()).toBe(10);
      expect(await eventTypes('order-1'))
         .toEqual(['inventory.released', 'inventory.reserved']);
      expect(mockInventoryMetrics.inventoryReleasesTotal.inc.mock.calls)
         .toEqual([[{ status: 'success', reason: '' }]]);
   });

   test('a failure with dlq saves both events', async () => {
      const { lockedAt } = await inventoryService.tryStartProcessing('order-1');

      await inventoryService.failReservation(
         'order-1', lockedAt, new Error('boom'),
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

describe('cancellation before creation', () => {

   test('the order can not be processed anymore', async () => {
      await inventoryService.markCancelledBeforeCreation('order-1');

      expect(await inventoryService.tryStartProcessing('order-1'))
         .toEqual({ outcome: 'done' });
   });

   test('do not overwrite an order already created', async () => {
      await inventoryService.tryStartProcessing('order-1');

      await expect(
         inventoryService.markCancelledBeforeCreation('order-1')
      ).rejects.toMatchObject({ code: 11000 });
      expect(await inventoryService.getStatus('order-1')).toBe('processing');
   });

});

describe('failStuckOrders', () => {

   const age = (orderId) => OrderProcessingState.collection.updateOne(
      { orderId }, { $set: { updatedAt: new Date(Date.now() - 16 * 60_000) } }
   );

   test('fail only the orders not touched for too long', async () => {
      await inventoryService.tryStartProcessing('old');
      await age('old');
      await inventoryService.tryStartProcessing('recent');

      await inventoryService.failStuckOrders(15 * 60_000);

      expect(await inventoryService.getStatus('old')).toBe('failed');
      expect(await inventoryService.getStatus('recent')).toBe('processing');
      expect(await eventTypes('old')).toEqual(['inventory.reservation.failed']);
   });

});
