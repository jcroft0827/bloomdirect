import mongoose, { Schema } from "mongoose";

// Aggregate operational telemetry only; never persist job responses,
// processor payloads, account identifiers, customer data or raw errors.
const metricSchema = new Schema({
  key: {
    type: String, required: true, enum: [
      "paymentChecks", "paymentsCompleted", "paymentExceptions", "referenceChecks", "referencesRecovered",
      "referencesUnresolved", "inventoryChecks", "inventoryReleased", "inventoryHeld", "inventoryErrors",
      "deliveryOrdersChecked", "deliveryTasksCompleted", "deliveryTasksReview", "deliveryInterrupted", "deliveryReviewOrders",
      "webhooksSelected", "webhooksClaimed", "webhooksDelivered", "webhooksFailed", "webhooksSkippedInactive",
      "webhooksRequeuedStale", "webhooksDueRemaining",
    ],
  },
  value: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
}, { _id: false });

const recoveryJobRunSchema = new Schema({
  job: { type: String, required: true, enum: ["commerce_recovery", "webhook_retry"] },
  status: { type: String, required: true, enum: ["running", "completed", "attention", "failed"] },
  startedAt: { type: Date, required: true },
  finishedAt: { type: Date, default: null },
  code: { type: String, enum: ["", "RUN_FAILED", "SUMMARY_UNAVAILABLE", "BACKLOG_UNAVAILABLE"], default: "" },
  metrics: { type: [metricSchema], default: [] },
}, { strict: true, minimize: false });

recoveryJobRunSchema.index({ job: 1, startedAt: -1, _id: -1 });
recoveryJobRunSchema.index({ job: 1, status: 1, finishedAt: -1 });
// Only monitoring rows expire. No checkout, inventory or order documents are affected.
recoveryJobRunSchema.index({ startedAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

export default mongoose.models.RecoveryJobRun || mongoose.model("RecoveryJobRun", recoveryJobRunSchema);
