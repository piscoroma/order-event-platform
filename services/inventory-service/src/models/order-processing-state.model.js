const mongoose = require('mongoose');

const orderProcessingStateSchema = new mongoose.Schema(
   {
      orderId: { type: String, required: true, unique: true },
      status: {
         type: String,
         enum: ['processing', 'done', 'failed', 'cancelled'],
         required: true,
      },
   },
   { timestamps: true }
);

const OrderProcessingState = mongoose.model(
   'OrderProcessingState', orderProcessingStateSchema, 'orderProcessingStates'
);

module.exports = OrderProcessingState;