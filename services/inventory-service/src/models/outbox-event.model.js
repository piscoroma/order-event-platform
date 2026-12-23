const mongoose = require('mongoose');

const PUBLISHED_TTL_SECONDS = 7 * 24 * 60 * 60;

const outboxEventSchema = new mongoose.Schema(
   {
      eventId: { type: String, required: true, unique: true },
      // NATS subject, e.g. inventory.reserved
      eventType: { type: String, required: true },
      orderId: { type: String, required: true },
      payload: { type: mongoose.Schema.Types.Mixed, required: true },
      correlationId: { type: String },
      // null until the event has been published
      publishedAt: { type: Date, default: null },
      // While in the future, a publisher instance owns the event
      lockedUntil: { type: Date, default: null }
   },
   { timestamps: true }
);

outboxEventSchema.index({ publishedAt: 1, lockedUntil: 1, createdAt: 1 });
// TTL: removes published events only, null values never expire.
outboxEventSchema.index(
   { publishedAt: 1 },
   { expireAfterSeconds: PUBLISHED_TTL_SECONDS }
);

module.exports = mongoose.model('OutboxEvent', outboxEventSchema);
