const OutboxEvent = require('../../src/models/outbox-event.model');
const createOutboxRepository = require('../../src/repositories/outbox.repository');
const createOutboxPublisher = require('../../src/messaging/outbox.publisher');
const { mockLogger } = require('../utils/mock_logger');

const outboxRepository = createOutboxRepository();

const save = (eventId, orderId, eventType = 'inventory.reserved') =>
   outboxRepository.create({ eventId, orderId, eventType, payload: { orderId } });

function setup() {
   const js = { publish: jest.fn().mockResolvedValue() };
   const publisher = createOutboxPublisher(
      { natsClient: { getJs: () => js }, outboxRepository, logger: mockLogger }
   );
   const sentIds = () => js.publish.mock.calls.map((call) => call[2].msgID);
   return { js, publisher, sentIds };
}

beforeAll(async () => {
   await OutboxEvent.init();
});

test('publish every pending event once', async () => {
   const { publisher, sentIds } = setup();
   await save('e1', 'o1');
   await save('e2', 'o2');

   await publisher.publishPending();
   await publisher.publishPending();

   expect(sentIds()).toEqual(['e1', 'e2']);
});

test('a failed event blocks only the following ones of its order', async () => {
   const { js, publisher, sentIds } = setup();
   await save('e1', 'o1');
   await save('e2', 'o1', 'inventory.released');
   await save('e3', 'o2');
   js.publish.mockRejectedValueOnce(new Error('NATS down'));

   await expect(publisher.publishPending()).rejects.toThrow('NATS down');
   await publisher.publishPending();
   expect(sentIds()).toEqual(['e1', 'e3']);

   await OutboxEvent.updateMany({ publishedAt: null }, { lockedUntil: null });
   await publisher.publishPending();
   expect(sentIds()).toEqual(['e1', 'e3', 'e1', 'e2']);
});

test('the same event is never claimed twice', async () => {
   await save('e1', 'o1');
   await save('e2', 'o2');

   const claims = await Promise.all(
      [1, 2, 3].map(() => outboxRepository.claimNext(30_000))
   );

   expect(claims.filter(Boolean).map((c) => c.eventId).sort()).toEqual(['e1', 'e2']);
});
