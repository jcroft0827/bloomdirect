export const POST_PAYMENT_TASKS = ["customer_email", "florist_email", "tfpos"] as const;
export type PostPaymentTask = (typeof POST_PAYMENT_TASKS)[number];
export type DispatchOutcome = { state: "completed" | "skipped" | "review"; code: string };

// Never expire a running claim back to pending. The remote side may have accepted it.
export const STALE_DISPATCH_MS = 15 * 60 * 1000;

export function buildPostPaymentQueue(now: Date) {
  return POST_PAYMENT_TASKS.map((key) => ({
    key, state: "pending", claimId: "", changedAt: now, code: "",
  }));
}

export function buildQueueWrite(orderId: string, checkoutAttemptId: string, now: Date) {
  return {
    filter: { _id: orderId, checkoutAttempt: checkoutAttemptId, postPaymentDispatch: { $exists: false } },
    update: { $set: { postPaymentDispatch: buildPostPaymentQueue(now) } },
  };
}

export function buildDispatchClaim(orderId: string, key: PostPaymentTask, claimId: string, now: Date) {
  return {
    filter: { _id: orderId, postPaymentDispatch: { $elemMatch: { key, state: "pending" } } },
    update: { $set: {
      "postPaymentDispatch.$.state": "running",
      "postPaymentDispatch.$.claimId": claimId,
      "postPaymentDispatch.$.changedAt": now,
      "postPaymentDispatch.$.code": "",
    } },
  };
}

export function buildDispatchFinish(orderId: string, key: PostPaymentTask, claimId: string, outcome: DispatchOutcome, now: Date) {
  return {
    filter: { _id: orderId, postPaymentDispatch: { $elemMatch: {
      key, claimId, $or: [{ state: "running" }, { state: "review", code: "INTERRUPTED_DISPATCH" }],
    } } },
    update: { $set: {
      "postPaymentDispatch.$.state": outcome.state,
      "postPaymentDispatch.$.changedAt": now,
      "postPaymentDispatch.$.code": outcome.code,
    } },
  };
}

export function buildStaleDispatchWrite(key: PostPaymentTask, now: Date) {
  return {
    filter: { postPaymentDispatch: { $elemMatch: {
      key, state: "running", changedAt: { $lte: new Date(now.getTime() - STALE_DISPATCH_MS) },
    } } },
    update: { $set: {
      "postPaymentDispatch.$.state": "review",
      "postPaymentDispatch.$.changedAt": now,
      "postPaymentDispatch.$.code": "INTERRUPTED_DISPATCH",
    } },
  };
}

export function confirmedPlacementEmail(events: unknown, kind: "customer_order_confirmation" | "florist_new_order") {
  return Array.isArray(events) && events.some((event) =>
    event?.kind === kind && typeof event.resendId === "string" && event.resendId.trim().length > 0,
  );
}
