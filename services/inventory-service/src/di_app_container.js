const { createContainer, asValue, asFunction, InjectionMode } = require('awilix');

const createLogger = require('@order-event-platform/shared/observability/logger');
const createRegistry = require('@order-event-platform/shared/observability/registry');
const createHttpMetrics = require('@order-event-platform/shared/observability/http.metrics');
const createNatsMetrics = require('@order-event-platform/shared/observability/nats.metrics');
const createMongoClient = require('@order-event-platform/shared/db/mongo.client');
const createNatsClient = require('@order-event-platform/shared/messaging/nats');
const createJwtService = require('@order-event-platform/shared/auth/jwt.service')
const createAuthenticationMw = require('@order-event-platform/shared/middlewares/authentication.middleware')
const createRequestContextMw = require('@order-event-platform/shared/middlewares/requestContext.middleware')
const createErrorHandlerMw = require('@order-event-platform/shared/middlewares/error.middleware')
const createRequestLoggerMw = require('@order-event-platform/shared/middlewares/requestLogger.middleware')
const createHttpMetricsMw = require('@order-event-platform/shared/middlewares/metrics.middleware')
const { loadJwtKeys } = require('@order-event-platform/shared/auth/loadJwtKeys')

const { loadConfig } = require('./config/config');
const createInventoryMetrics = require('./observability/inventory.metrics')
const createInventoryService = require('./services/inventory.service');
const createInventoryController = require('./controllers/inventory.controller');
const createSystemController = require('./controllers/system.controller');
const createInventoryRoutes = require('./routes/inventory.routes');
const createSystemRoutes = require('./routes/system.routes');
const createStuckOrdersSweeper = require('./jobs/stuck-orders.sweeper');
const createOrderConsumer = require('./messaging/order.consumer');
const createOutboxPublisher = require('./messaging/outbox.publisher');
const createOutboxRepository = require('./repositories/outbox.repository');

const container = createContainer({
   injectionMode: InjectionMode.PROXY
});

const config = loadConfig();
const jwtKeys = loadJwtKeys(config.jwt);

container.register({
   // config
   configServer: asValue(config.server),
   configMongo: asValue(config.mongo),
   configNats: asValue(config.nats),
   configLog: asValue(config.logger),
   configJwt: asValue({
      ...config.jwt,
      ...jwtKeys
    }),

   // registry
   register: asValue(createRegistry(config.serviceName)),

   // logger
   logger: asFunction(createLogger).singleton(),

   // metrics
   httpMetrics: asFunction(createHttpMetrics).singleton(),
   natsMetrics: asFunction(createNatsMetrics).singleton(),
   inventoryMetrics: asFunction(createInventoryMetrics).singleton(),

   jwtService: asFunction(createJwtService).singleton(),

   // middlewares
   authenticationMw: asFunction(createAuthenticationMw).singleton(),
   requestContextMw: asFunction(createRequestContextMw).singleton(),
   errorHandlerMw: asFunction(createErrorHandlerMw).singleton(),
   requestLoggerMw: asFunction(createRequestLoggerMw).singleton(),
   httpMetricsMw: asFunction(createHttpMetricsMw).singleton(),

   // db
   mongoClient: asFunction(createMongoClient).singleton(),

    // messaging
   natsClient: asFunction(createNatsClient).singleton(),
   orderConsumer: asFunction(createOrderConsumer).singleton(),
   outboxPublisher: asFunction(createOutboxPublisher).singleton(),

   // jobs
   stuckOrdersSweeper: asFunction(createStuckOrdersSweeper).singleton(),

   // repositories
   outboxRepository: asFunction(createOutboxRepository).singleton(),

   // service
   inventoryService: asFunction(createInventoryService).singleton(),

   // controller
   inventoryController: asFunction(createInventoryController).singleton(),
   systemController: asFunction(createSystemController).singleton(),

   // routes
   inventoryRoutes: asFunction(createInventoryRoutes).singleton(),
   systemRoutes: asFunction(createSystemRoutes).singleton()

});

module.exports = container;