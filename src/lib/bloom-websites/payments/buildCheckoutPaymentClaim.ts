import type { CalculateBloomWebsiteCheckoutTaxResult } from "../tax/calculateBloomWebsiteCheckoutTax";
import type { CouponPaymentSnapshot } from "../coupons/buildCouponPaymentSnapshot";

/** A single compare-and-set owns payment creation and all frozen financial data.
 * Calculations may race, but no losing request may persist them separately.
 */
export function buildCheckoutPaymentClaim({
  attemptId, reservationId, tax, checkoutSnapshot, couponSnapshot,
  provider, merchantConnectionId, providerAccountId, paymentMode, recoveryKey, paymentIdempotencyKey, paymentStartedAt,
}: {
  attemptId: string;
  reservationId: string;
  tax: CalculateBloomWebsiteCheckoutTaxResult;
  checkoutSnapshot: unknown;
  couponSnapshot: CouponPaymentSnapshot | null;
  provider: "stripe" | "fiserv";
  merchantConnectionId: string;
  providerAccountId: string;
  paymentMode: "sandbox" | "live";
  recoveryKey: string;
  paymentIdempotencyKey: string;
  paymentStartedAt: Date;
}) {
  return {
    filter: {
      _id: attemptId,
      status: "validated",
      "inventory.status": "reserved",
      "inventory.reservation": reservationId,
    },
    update: {
      $set: {
        status: "payment_processing",
        expiresAt: null,
        "payment.provider": provider,
        "payment.merchantConnectionId": merchantConnectionId,
        "payment.providerAccountId": providerAccountId,
        "payment.mode": paymentMode,
        "payment.recoveryKey": recoveryKey,
        "payment.providerPaymentId": "",
        "payment.providerStatus": "",
        "payment.idempotencyKey": paymentIdempotencyKey,
        "payment.amountCents": tax.finalTotalCents,
        "payment.paymentStartedAt": paymentStartedAt,
        "tax.status": "calculated",
        "tax.provider": tax.calculation.provider,
        "tax.providerCalculationId": tax.calculation.providerCalculationId,
        "tax.calculationSnapshot": tax.calculation,
        "tax.inputFingerprint": tax.inputFingerprint,
        "tax.taxableSubtotalCents": tax.calculation.taxableSubtotalCents,
        "tax.taxAmountCents": tax.taxAmountCents,
        "tax.finalTotalCents": tax.finalTotalCents,
        "tax.calculatedAt": paymentStartedAt,
        "tip.amountCents": tax.tipCents,
        checkoutSnapshot,
        couponSnapshot,
        "lastError.code": "",
        "lastError.message": "",
        "lastError.occurredAt": null,
      },
    },
  };
}
