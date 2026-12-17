export const OPERATION_VIEWS = ["payments", "delivery", "inventory", "coupons"] as const;
export type OperationView = (typeof OPERATION_VIEWS)[number];
export const OPERATION_PAGE_SIZE = 25;
export const OPERATION_MAX_PAGE = 1000;
export const PAYMENT_GRACE_MS = 2 * 60 * 1000;
export const ATTENTION_AGE_MS = 15 * 60 * 1000;

export function parseOperationView(value: unknown): OperationView {
  return OPERATION_VIEWS.find(view => view === value) ?? "payments";
}

export function parseOperationPage(value: unknown): number {
  if (typeof value !== "string" || !/^\d{1,4}$/.test(value)) return 1;
  return Math.max(1, Math.min(OPERATION_MAX_PAGE, Number(value)));
}

type Collections = { attempts: string };
type Stage = Record<string, unknown>;

// Compare the original activity timestamp, not updatedAt: cron runs can
// update otherwise unresolved records repeatedly.
function oldEnough(primary: string, cutoff: Date) {
  return { $expr: { $lte: [{ $ifNull: [primary, "$createdAt"] }, cutoff] } };
}

export function paymentAttentionFilter(now: Date) {
  const grace = new Date(now.getTime() - PAYMENT_GRACE_MS);
  const stale = new Date(now.getTime() - ATTENTION_AGE_MS);
  return { $or: [
    { status: "payment_succeeded", ...oldEnough("$payment.paymentSucceededAt", grace) },
    { status: "payment_processing", "payment.providerPaymentId": { $in: ["", null] },
      ...oldEnough("$payment.paymentStartedAt", grace) },
    { status: "payment_processing", "payment.providerStatus": "succeeded",
      ...oldEnough("$payment.paymentStartedAt", grace) },
    { status: "payment_processing", ...oldEnough("$payment.paymentStartedAt", stale) },
    // A still-unresolved legacy record must not silently disappear under TTL.
    { expiresAt: { $type: "date" }, $or: [
      { status: { $in: ["payment_processing", "payment_succeeded"] } },
      { "inventory.status": "reserved" },
    ] },
  ] };
}

export function deliveryAttentionFilter(now: Date) {
  return { postPaymentDispatch: { $elemMatch: { $or: [
    { state: "review" },
    { state: { $in: ["pending", "running"] }, changedAt: { $lte: new Date(now.getTime() - ATTENTION_AGE_MS) } },
  ] } } };
}

export function taskNeedsAttention(task: { state?: unknown; changedAt?: unknown }, now: Date) {
  if (task.state === "review") return true;
  return (task.state === "pending" || task.state === "running") &&
    task.changedAt instanceof Date && task.changedAt.getTime() <= now.getTime() - ATTENTION_AGE_MS;
}

// Never pass a snapshot, processor payload, recovery key, claim ID, free-text
// provider error, recipient, credentials, or customer contact into the report.
export function operationSourceStages(view: OperationView, now: Date, collections: Collections): Stage[] {
  if (view === "payments") return [
    { $match: paymentAttentionFilter(now) },
    { $project: {
      shop: 1, website: 1, attemptId: 1, status: 1, expiresAt: 1, createdAt: 1,
      "payment.provider": 1, "payment.mode": 1, "payment.providerPaymentId": 1,
      "payment.providerStatus": 1, "payment.amountCents": 1,
      "payment.paymentStartedAt": 1, "payment.paymentSucceededAt": 1,
      "payment.lastReferenceRecoveryAt": 1, "inventory.status": 1, "lastError.code": 1,
    } },
    { $addFields: { attentionAt: { $ifNull: ["$payment.paymentSucceededAt", { $ifNull: ["$payment.paymentStartedAt", "$createdAt"] }] } } },
  ];

  if (view === "delivery") return [
    { $match: deliveryAttentionFilter(now) },
    { $project: {
      shop: 1, website: 1, orderNumber: 1, placedAt: 1, status: 1,
      "postPaymentDispatch.key": 1, "postPaymentDispatch.state": 1,
      "postPaymentDispatch.code": 1, "postPaymentDispatch.changedAt": 1,
    } },
    { $addFields: { attentionAt: "$placedAt" } },
  ];

  // A scoped checkout join also detects legacy missing/deleted/mismatched
  // checkout records even after recovery extends an orphan's expiry.
  const lookup = (local: string, foreign: "_id" | "attemptId") => ({
    $lookup: {
      from: collections.attempts,
      let: { reference: local, owner: "$shop", site: "$website" },
      pipeline: [
        { $match: { $expr: { $and: [
          { $eq: ["$" + foreign, "$$reference"] },
          { $eq: ["$shop", "$$owner"] },
          { $eq: ["$website", "$$site"] },
        ] } } },
        { $project: { _id: 1, status: 1, "couponSnapshot.couponId": 1, "payment.providerPaymentId": 1 } },
        { $limit: 1 },
      ],
      as: "linkedCheckout",
    },
  });

  if (view === "inventory") return [
    { $match: { status: "active" } },
    { $project: { shop: 1, website: 1, attemptId: 1, checkoutAttempt: 1, reservedAt: 1, expiresAt: 1 } },
    lookup("$checkoutAttempt", "_id"),
    { $match: { $or: [
      { expiresAt: { $lte: now } },
      { "linkedCheckout.0": { $exists: false } },
    ] } },
    { $addFields: { attentionAt: "$reservedAt" } },
    // No coupon snapshot or provider reference needed for inventory triage.
    { $project: { shop: 1, website: 1, attemptId: 1, expiresAt: 1, attentionAt: 1, "linkedCheckout.status": 1 } },
  ];

  return [
    { $match: { "reservations.expiresAt": { $lte: now } } },
    { $project: { shop: 1, website: 1, "reservations.attemptId": 1, "reservations.expiresAt": 1 } },
    { $unwind: "$reservations" },
    { $match: { "reservations.expiresAt": { $lte: now } } },
    lookup("$reservations.attemptId", "attemptId"),
    { $addFields: { attentionAt: "$reservations.expiresAt" } },
    // Only the coupon identity and the fact of a processor reference are necessary.
    { $project: {
      shop: 1, website: 1, "reservations.attemptId": 1, attentionAt: 1,
      "linkedCheckout.status": 1, "linkedCheckout.couponSnapshot.couponId": 1,
      "linkedCheckout.payment.providerPaymentId": 1,
    } },
  ];
}

export function buildOperationPipeline(view: OperationView, now: Date, collections: Collections, page: number | null): Stage[] {
  const stages = operationSourceStages(view, now, collections);
  if (page === null) return [...stages, { $count: "count" }];
  const safePage = Number.isInteger(page) ? Math.max(1, Math.min(OPERATION_MAX_PAGE, page)) : 1;
  return [...stages, {
    $facet: {
      totals: [{ $count: "count" }],
      rows: [
        { $sort: { attentionAt: 1, _id: 1, ...(view === "coupons" ? { "reservations.attemptId": 1 } : {}) } },
        { $skip: (safePage - 1) * OPERATION_PAGE_SIZE },
        { $limit: OPERATION_PAGE_SIZE },
      ],
    },
  }];
}

// Strict formatting prevents even a corrupt stored provider identifier from
// accidentally exposing a client_secret or other unexpected value.
export function safePaymentReference(value: unknown): string {
  return typeof value === "string" && /^pi_[A-Za-z0-9]{1,100}$/.test(value) ? value : "";
}

export function safeDiagnosticCode(value: unknown): string {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{1,79}$/.test(value) ? value : "";
}
