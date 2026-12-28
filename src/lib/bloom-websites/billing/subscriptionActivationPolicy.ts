/** Only Stripe's irreversible terminal subscription states allow a new purchase. */
export function subscriptionIsTerminal(status?: string | null): boolean {
  return status === "canceled" || status === "incomplete_expired";
}

type BillingSnapshot = {
  subscriptionId?: string | null;
  status?: string | null;
  customerId?: string | null;
  pendingCheckoutId?: string | null;
  pendingCheckoutSessionId?: string | null;
  syncRevision?: string | null;
  startedAt?: Date | null;
  pendingCheckoutQuoteId?: string | null;
  introOfferUnavailableAt?: Date | null;
  introOfferRedeemedAt?: Date | null;
};

/** Match the actually read values, including missing fields on pre-patch documents. */
export function billingSnapshotFilter(billing: BillingSnapshot = {}) {
  const fields: (keyof BillingSnapshot)[] = [
    "subscriptionId", "status", "customerId", "pendingCheckoutId",
    "pendingCheckoutSessionId", "syncRevision", "startedAt", "pendingCheckoutQuoteId",
    "introOfferUnavailableAt", "introOfferRedeemedAt",
  ];
  return Object.fromEntries(fields.map(field => [
    `billing.${field}`,
    billing[field] === undefined ? { $exists: false } : billing[field],
  ]));
}

/** An untracked subscription may bind only to this website's current durable claim. */
export function subscriptionBindingAllowed({
  billing, subscriptionId, customerId, attemptId,
}: {
  billing: BillingSnapshot;
  subscriptionId: string;
  customerId: string;
  attemptId?: string;
}): boolean {
  if (!subscriptionId || !customerId || billing.customerId !== customerId) return false;
  if (billing.subscriptionId === subscriptionId) return true;
  if (!attemptId || billing.pendingCheckoutId !== attemptId) return false;
  return billing.subscriptionId
    ? subscriptionIsTerminal(billing.status)
    : !billing.status || subscriptionIsTerminal(billing.status);
}

export const clearPendingCheckout = {
  "billing.pendingCheckoutId": "",
  "billing.pendingCheckoutSessionId": "",
  "billing.pendingCheckoutPeriod": null,
  "billing.pendingCheckoutAt": null,
  "billing.pendingCheckoutQuoteId": "",
};
