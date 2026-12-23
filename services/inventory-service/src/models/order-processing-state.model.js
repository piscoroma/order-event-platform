const mongoose = require('mongoose');

const orderProcessingStateSchema = new mongoose.Schema(
   {
      orderId: { type: String, required: true, unique: true },
      status: {
         type: String,
         enum: ['processing', 'done', 'failed', 'cancelled'],
         required: true,
      },
      // Timestamp of the current processing lease.
      lockedAt: { type: Date },
      // Temporary errors occurred while processing the order.
      failures: { type: Number, default: 0 },
      // What has actually been reserved: the source of truth for the release.
      reservedItems: {
         type: [{ _id: false, itemId: String, quantity: Number }],
         default: undefined
      }
   },
   { timestamps: true }
);

// Used to find the orders stuck in processing.
orderProcessingStateSchema.index({ status: 1, updatedAt: 1 });

const OrderProcessingState = mongoose.model(
   'OrderProcessingState', orderProcessingStateSchema, 'orderProcessingStates'
);

module.exports = OrderProcessingState;