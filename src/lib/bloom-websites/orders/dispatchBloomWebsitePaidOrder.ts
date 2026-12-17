import { randomUUID } from "crypto";
import { connectToDB } from "@/lib/mongoose";
import BloomWebsiteOrder from "@/models/BloomWebsiteOrder";
import BloomWebsitePosExport from "@/models/BloomWebsitePosExport";
import { sendBloomWebsitePlacedNotifications } from "./sendBloomWebsiteOrderNotifications";
import { sendBloomWebsiteOrderToTfpos } from "@/lib/bloom-websites/pos/tfpos/sendBloomWebsiteOrderToTfpos";
import {
  POST_PAYMENT_TASKS, buildQueueWrite, buildDispatchClaim, buildDispatchFinish,
  buildStaleDispatchWrite, confirmedPlacementEmail,
  type DispatchOutcome, type PostPaymentTask,
} from "./postPaymentDispatchPolicy";

// Queue only when the finalizer has completed all financial/inventory writes.
// If a concurrent finalizer queued it first, respect that queue unchanged.
export async function queueBloomWebsitePaidOrder(orderId: string, checkoutAttemptId: string) {
  const write = buildQueueWrite(orderId, checkoutAttemptId, new Date());
  const result = await BloomWebsiteOrder.updateOne(write.filter, write.update);
  if (result.modifiedCount === 1) return;
  if (!await BloomWebsiteOrder.exists({
    _id: orderId, checkoutAttempt: checkoutAttemptId, "postPaymentDispatch.0": { $exists: true },
  })) {
    throw new Error("Could not persist the paid-order dispatch queue.");
  }
}

async function deliver(orderId: string, key: PostPaymentTask): Promise<DispatchOutcome> {
  const order = await BloomWebsiteOrder.findById(orderId)
    .select("status payment.status").lean<any>();
  if (!order || order.status === "canceled" || order.payment?.status !== "paid") {
    return { state: "review", code: "ORDER_NO_LONGER_ELIGIBLE" };
  }

  if (key === "tfpos") {
    const result = await sendBloomWebsiteOrderToTfpos({ orderId, trigger: "automatic" });
    if (!result.skipped) return { state: "completed", code: "POS_UPLOADED" };
    if (result.reasonCode === "not_enabled") return { state: "skipped", code: "POS_NOT_ENABLED" };
    // An earlier/manual attempt is not necessarily proof of an upload.
    const uploaded = await BloomWebsitePosExport.exists({ order: orderId, status: "uploaded" });
    return uploaded
      ? { state: "completed", code: "POS_PREVIOUSLY_UPLOADED" }
      : { state: "review", code: "POS_PRIOR_ATTEMPT_UNCONFIRMED" };
  }

  const customer = key === "customer_email";
  await sendBloomWebsitePlacedNotifications(orderId, customer ? "customer" : "florist");
  const saved = await BloomWebsiteOrder.findById(orderId)
    .select("communications.events").lean<any>();
  return confirmedPlacementEmail(saved?.communications?.events, customer ? "customer_order_confirmation" : "florist_new_order")
    ? { state: "completed", code: "EMAIL_ACCEPTED" }
    : { state: "review", code: "EMAIL_ACCEPTANCE_UNCONFIRMED" };
}

export async function dispatchBloomWebsitePaidOrder(orderId: string) {
  const counts = { claimed: 0, completed: 0, skipped: 0, review: 0 };
  for (const key of POST_PAYMENT_TASKS) {
    const claimId = randomUUID();
    const claim = buildDispatchClaim(orderId, key, claimId, new Date());
    const result = await BloomWebsiteOrder.updateOne(claim.filter, claim.update);
    if (result.modifiedCount !== 1) continue;
    counts.claimed += 1;

    let outcome: DispatchOutcome;
    try {
      outcome = await deliver(orderId, key);
    } catch {
      // A network error is not proof that the external service did nothing.
      // Never replay a claimed delivery automatically.
      outcome = { state: "review", code: "DISPATCH_OUTCOME_UNCONFIRMED" };
    }

    const finish = buildDispatchFinish(orderId, key, claimId, outcome, new Date());
    const persisted = await BloomWebsiteOrder.updateOne(finish.filter, finish.update);
    if (persisted.modifiedCount === 1) counts[outcome.state] += 1;
  }
  return counts;
}

export async function recoverBloomWebsitePaidOrderDispatches(limit = 5) {
  await connectToDB();
  let interrupted = 0;
  for (const key of POST_PAYMENT_TASKS) {
    const stale = buildStaleDispatchWrite(key, new Date());
    const result = await BloomWebsiteOrder.updateMany(stale.filter, stale.update);
    interrupted += result.modifiedCount;
  }
  const orders = await BloomWebsiteOrder.find({ "postPaymentDispatch.state": "pending" })
    .sort({ placedAt: 1, _id: 1 })
    .limit(Math.max(1, Math.min(5, Math.round(limit))))
    .select("_id").lean<any[]>();
  const totals = { checked: orders.length, claimed: 0, completed: 0, skipped: 0, review: 0, interrupted };
  for (const order of orders) {
    const counts = await dispatchBloomWebsitePaidOrder(String(order._id));
    totals.claimed += counts.claimed;
    totals.completed += counts.completed;
    totals.skipped += counts.skipped;
    totals.review += counts.review;
  }
  const ordersRequiringReview = await BloomWebsiteOrder.countDocuments({ "postPaymentDispatch.state": "review" });
  return { ...totals, ordersRequiringReview };
}
