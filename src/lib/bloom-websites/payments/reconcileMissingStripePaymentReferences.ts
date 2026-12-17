import BloomWebsiteCheckoutAttempt from "@/models/BloomWebsiteCheckoutAttempt";
import { couponOwnerUiSandboxReady } from "@/lib/bloom-websites/coupons/authorizeCouponSandboxPreparation";
import { isStripeLiveCheckout } from "./checkoutPaymentPolicy";
import { buildRecoveredStripeReferenceWrite, isStripeRecoveryIdentity, type StripeRecoveryIdentity } from "./paymentRecoveryPolicy";
import { findExistingStripePaymentReference } from "./providers/stripe";

const MINIMUM_ATTEMPT_AGE_MS = 2 * 60 * 1000;
const RECHECK_INTERVAL_MS = 5 * 60 * 1000;

/** Positive recovery only: oldest missing references get a bounded read-only
 * search of the frozen connected account. A miss/error never releases holds.
 */
export async function reconcileMissingStripePaymentReferences(limit: number) {
  const mode = couponOwnerUiSandboxReady() ? "sandbox" : isStripeLiveCheckout() ? "live" : null;
  if (!mode) return { checked: 0, recovered: 0, results: [] };
  const now = new Date();
  const eligible = {
    status: "payment_processing",
    "payment.provider": "stripe",
    "payment.mode": mode,
    "payment.providerAccountId": { $type: "string", $gt: "" },
    "payment.recoveryKey": { $type: "string", $gt: "" },
    "payment.providerPaymentId": { $in: ["", null] },
    "payment.paymentStartedAt": { $lte: new Date(now.getTime() - MINIMUM_ATTEMPT_AGE_MS) },
    $or: [
      { "payment.lastReferenceRecoveryAt": null },
      { "payment.lastReferenceRecoveryAt": { $lte: new Date(now.getTime() - RECHECK_INTERVAL_MS) } },
    ],
  };
  const attempts = await BloomWebsiteCheckoutAttempt.find(eligible)
    .sort({ "payment.lastReferenceRecoveryAt": 1, "payment.paymentStartedAt": 1 })
    .limit(Math.max(1, Math.min(10, Math.round(limit))))
    .select("_id attemptId website shop payment tax.finalTotalCents")
    .lean<any[]>();
  const results: Array<{ attemptId: string; recovered: boolean; code: string }> = [];
  for (const attempt of attempts) {
    const attemptId = String(attempt.attemptId);
    try {
      // Per-attempt check lease prevents two cron runs from searching the same
      // intent repeatedly. The attachment itself is also compare-and-set.
      const claimed = await BloomWebsiteCheckoutAttempt.updateOne(
        { _id: attempt._id, ...eligible },
        { $set: { "payment.lastReferenceRecoveryAt": now, expiresAt: null } },
      );
      if (claimed.modifiedCount !== 1) continue;
      const identity: StripeRecoveryIdentity = {
        attemptId, websiteId: String(attempt.website), shopId: String(attempt.shop),
        accountId: attempt.payment.providerAccountId, recoveryKey: attempt.payment.recoveryKey, mode,
        amountCents: attempt.payment.amountCents,
      };
      if (!isStripeRecoveryIdentity(identity) || attempt.tax?.finalTotalCents !== identity.amountCents) {
        results.push({ attemptId, recovered: false, code: "PAYMENT_RECOVERY_IDENTITY_INVALID" });
        continue;
      }
      const reference = await findExistingStripePaymentReference(identity);
      const write = reference && buildRecoveredStripeReferenceWrite(identity, reference);
      if (!write) {
        results.push({ attemptId, recovered: false, code: "PAYMENT_REFERENCE_UNRESOLVED" });
        continue;
      }
      const saved = await BloomWebsiteCheckoutAttempt.updateOne(
        { _id: attempt._id, ...write.filter }, write.update,
      );
      results.push({ attemptId, recovered: saved.modifiedCount === 1,
        code: saved.modifiedCount === 1 ? "PAYMENT_REFERENCE_RECOVERED" : "PAYMENT_REFERENCE_RACE_RECHECK" });
    } catch {
      // No raw processor errors, client secrets or customer information in the
      // job response. Failure is a review/retry state, never a release signal.
      results.push({ attemptId, recovered: false, code: "PAYMENT_REFERENCE_LOOKUP_FAILED" });
    }
  }
  return { checked: results.length, recovered: results.filter(r => r.recovered).length, results };
}
