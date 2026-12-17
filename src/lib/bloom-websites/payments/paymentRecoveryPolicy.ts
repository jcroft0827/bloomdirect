/** Pure recovery rules. Absence of a provider reference/search result is never
 * proof that payment creation failed. Recovery does not create PaymentIntents.
 */
export function terminalCheckoutExpiry(now = new Date()) {
  return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
}

export function legacyUnresolvedCheckoutFilter() {
  return {
    expiresAt: { $type: "date" },
    $or: [
      { status: { $in: ["payment_processing", "payment_succeeded"] } },
      { "inventory.status": "reserved" },
    ],
  };
}

export type StripeRecoveryIdentity = {
  attemptId: string;
  websiteId: string;
  shopId: string;
  accountId: string;
  recoveryKey: string;
  mode: "sandbox" | "live";
  amountCents: number;
};

export type StripeRecoveryCandidate = {
  id: string;
  accountId: string;
  livemode: boolean;
  amountCents: number;
  currency: string;
  metadata: Record<string, string>;
  status: string;
};

export function isStripeRecoveryIdentity(input: StripeRecoveryIdentity): boolean {
  return /^[a-zA-Z0-9:_-]{8,160}$/.test(input.attemptId) &&
    /^[0-9a-f]{24}$/i.test(input.websiteId) &&
    /^[0-9a-f]{24}$/i.test(input.shopId) &&
    /^acct_[a-zA-Z0-9]+$/.test(input.accountId) &&
    /^[0-9a-f-]{36}$/i.test(input.recoveryKey) &&
    (input.mode === "sandbox" || input.mode === "live") &&
    Number.isSafeInteger(input.amountCents) && input.amountCents >= 50;
}

export function matchesStripeRecoveryCandidate(
  expected: StripeRecoveryIdentity,
  candidate: StripeRecoveryCandidate,
): boolean {
  return isStripeRecoveryIdentity(expected) &&
    /^pi_[a-zA-Z0-9]+$/.test(candidate.id) &&
    candidate.accountId === expected.accountId &&
    candidate.livemode === (expected.mode === "live") &&
    candidate.amountCents === expected.amountCents &&
    candidate.currency.toLowerCase() === "usd" &&
    candidate.metadata.bloomAttemptId === expected.attemptId &&
    candidate.metadata.bloomWebsiteId === expected.websiteId &&
    candidate.metadata.bloomShopId === expected.shopId &&
    candidate.metadata.bloomRecoveryKey === expected.recoveryKey &&
    ["requires_payment_method", "requires_action", "processing", "succeeded", "canceled"].includes(candidate.status);
}

/** Only a specific, positively verified intent can fill an empty reference.
 * The original request and recovery can race, but neither can replace an ID.
 */
export function buildRecoveredStripeReferenceWrite(
  expected: StripeRecoveryIdentity,
  candidate: StripeRecoveryCandidate,
) {
  if (!matchesStripeRecoveryCandidate(expected, candidate)) return null;
  return {
    filter: {
      attemptId: expected.attemptId,
      website: expected.websiteId,
      shop: expected.shopId,
      status: "payment_processing",
      "payment.provider": "stripe",
      "payment.providerAccountId": expected.accountId,
      "payment.mode": expected.mode,
      "payment.recoveryKey": expected.recoveryKey,
      "payment.amountCents": expected.amountCents,
      "tax.finalTotalCents": expected.amountCents,
      "payment.providerPaymentId": { $in: ["", null] },
    },
    update: { $set: {
      "payment.providerPaymentId": candidate.id,
      "payment.providerStatus": candidate.status,
      expiresAt: null,
      "lastError.code": "",
      "lastError.message": "",
      "lastError.occurredAt": null,
    } },
  };
}

/** Existing migrated attempts may lack the account snapshot. For those,
 * require the original merchant connection ID; do not switch connection rows.
 */
export function matchesRecordedMerchant(
  payment: { merchantConnectionId?: unknown; providerAccountId?: unknown },
  merchant: { id: string; providerAccountId: string },
) {
  return Boolean(payment.merchantConnectionId) &&
    String(payment.merchantConnectionId) === merchant.id &&
    (!payment.providerAccountId || payment.providerAccountId === merchant.providerAccountId);
}

/** Only expected waiting or confirmed terminal errors are acknowledgements.
 * Unknown failures (including DB errors) must be retried by Stripe.
 */
export function shouldRetryPaymentWebhook(eventType: string, code: unknown): boolean {
  if (code === "PAYMENT_FAILED" || code === "PAYMENT_CANCELED") return false;
  if (code === "PAYMENT_NOT_SUCCEEDED") return eventType === "payment_intent.succeeded";
  return true;
}

/** Explicit durable proof written only by pre-provider abort/expiry paths. */
export function isProvenPreProviderClose(attempt: {
  status?: unknown;
  payment?: { providerPaymentId?: unknown; idempotencyKey?: unknown };
  lastError?: { code?: unknown };
}): boolean {
  if (attempt.status !== "failed" || attempt.payment?.providerPaymentId) return false;
  return attempt.lastError?.code === "PAYMENT_ABORTED_BEFORE_PROVIDER" ||
    (attempt.lastError?.code === "CHECKOUT_EXPIRED" && !attempt.payment?.idempotencyKey);
}

/** Use the same amount/mode/account checks before retry, cancellation or
 * finalization. A Stripe "succeeded" intent must have actually received the
 * full amount, rather than merely having the intended amount configured.
 */
export function matchesStripeRetrievedPayment(
  expected: { providerPaymentId: string; amountCents: unknown; mode?: unknown },
  actual: { providerPaymentId: string; amountCents: number | null; currency: string;
    status: string; receivedAmountCents?: number; livemode?: boolean },
) {
  return Number.isSafeInteger(expected.amountCents) &&
    expected.providerPaymentId === actual.providerPaymentId &&
    expected.amountCents === actual.amountCents &&
    actual.currency === "USD" &&
    (!expected.mode || actual.livemode === (expected.mode === "live")) &&
    (actual.status !== "succeeded" || actual.receivedAmountCents === expected.amountCents);
}
