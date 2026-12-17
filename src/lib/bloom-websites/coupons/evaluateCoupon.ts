import { createHash } from "node:crypto";

/**
 * Pure, deterministic coupon eligibility calculation.
 * No client-supplied amount from this function is authoritative for payment.
 * Commerce C2B payment integration must recalculate using server-side preflight.
 */
export type CouponDiscountType = "percentage" | "fixed";

export type CouponDefinition = {
  code: string;
  discountType: CouponDiscountType;
  /** Percentage basis points (10_000 = 100%), or fixed cents. */
  amount: number;
  minimumMerchandiseCents: number;
  startsAt?: Date | string | null;
  expiresAt?: Date | string | null;
  usageLimit?: number | null;
  redemptionCount: number;
  isActive: boolean;
};

export type CouponEvaluation =
  | { ok: true; code: string; discountCents: number; merchandiseAfterDiscountCents: number }
  | { ok: false; reason: "INVALID_CODE" | "INACTIVE" | "NOT_STARTED" | "EXPIRED" | "USAGE_LIMIT" | "MINIMUM_NOT_MET" | "INVALID_CONFIGURATION" };

const CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;

export function normalizeCouponCode(input: string): string | null {
  const value = input.trim().toUpperCase();
  return CODE_PATTERN.test(value) ? value : null;
}

function validCents(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validDate(value: Date | string | null | undefined): number | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

export function evaluateCoupon(input: {
  coupon: CouponDefinition;
  code: string;
  merchandiseSubtotalCents: number;
  now?: Date;
}): CouponEvaluation {
  const { coupon, merchandiseSubtotalCents } = input;
  const code = normalizeCouponCode(input.code);
  if (!code || code !== normalizeCouponCode(coupon.code)) return { ok: false, reason: "INVALID_CODE" };
  const startsAt = validDate(coupon.startsAt);
  const expiresAt = validDate(coupon.expiresAt);
  if (
    !validCents(merchandiseSubtotalCents) ||
    !validCents(coupon.minimumMerchandiseCents) ||
    !validCents(coupon.redemptionCount) ||
    !Number.isSafeInteger(coupon.amount) || coupon.amount < 1 ||
    (coupon.discountType !== "fixed" && coupon.discountType !== "percentage") ||
    (coupon.discountType === "percentage" && coupon.amount > 10000) ||
    (coupon.discountType === "fixed" && !validCents(coupon.amount)) ||
    startsAt === undefined || expiresAt === undefined ||
    (coupon.usageLimit != null && (!Number.isSafeInteger(coupon.usageLimit) || coupon.usageLimit < 1))
  ) return { ok: false, reason: "INVALID_CONFIGURATION" };
  if (!coupon.isActive) return { ok: false, reason: "INACTIVE" };
  const now = (input.now ?? new Date()).getTime();
  if (startsAt !== null && now < startsAt) return { ok: false, reason: "NOT_STARTED" };
  // Coupon management stores date-only expiry as UTC midnight. Treat that whole
  // calendar date as valid, matching the florist's displayed end date.
  if (expiresAt !== null) {
    const expiryDate = new Date(expiresAt);
    const isDateOnly = expiryDate.getUTCHours() === 0 && expiryDate.getUTCMinutes() === 0 && expiryDate.getUTCSeconds() === 0 && expiryDate.getUTCMilliseconds() === 0;
    const expiryExclusive = expiresAt + (isDateOnly ? 86400000 : 0);
    if (now >= expiryExclusive) return { ok: false, reason: "EXPIRED" };
  }
  if (coupon.usageLimit != null && coupon.redemptionCount >= coupon.usageLimit) {
    return { ok: false, reason: "USAGE_LIMIT" };
  }
  if (merchandiseSubtotalCents < coupon.minimumMerchandiseCents) {
    return { ok: false, reason: "MINIMUM_NOT_MET" };
  }
  const discountCents = Math.min(
    merchandiseSubtotalCents,
    coupon.discountType === "fixed"
      ? coupon.amount
      : Math.round((merchandiseSubtotalCents * coupon.amount) / 10000),
  );
  return {
    ok: true,
    code,
    discountCents,
    merchandiseAfterDiscountCents: merchandiseSubtotalCents - discountCents,
  };
}

/** Snapshot only the financial terms; redemption counters are live state. */
export function captureCouponTerms(coupon: CouponDefinition) {
  const startsAt = validDate(coupon.startsAt);
  const expiresAt = validDate(coupon.expiresAt);
  if (startsAt === undefined || expiresAt === undefined) {
    throw new Error("Invalid coupon dates.");
  }
  return {
    code: coupon.code,
    discountType: coupon.discountType,
    amount: coupon.amount,
    minimumMerchandiseCents: coupon.minimumMerchandiseCents,
    startsAt: startsAt === null ? null : new Date(startsAt),
    expiresAt: expiresAt === null ? null : new Date(expiresAt),
    usageLimit: coupon.usageLimit ?? null,
    isActive: coupon.isActive,
  };
}

export type CouponTerms = ReturnType<typeof captureCouponTerms>;

function financialTerms(terms: CouponTerms) {
  const { isActive: _isActive, ...financial } = terms;
  return financial;
}

/** Build the SAME atomic predicate used by production and Mongo race tests.
 * Expired holds still count: only reconciliation may release them.
 */
export function buildCouponReservationWrite(input: {
  terms: CouponTerms;
  attemptId: string;
  merchandiseSubtotalCents: number;
  expectedDiscountCents: number;
  holdUntil: Date;
  now: Date;
}) {
  const { terms, attemptId, merchandiseSubtotalCents, expectedDiscountCents, holdUntil, now } = input;
  const result = evaluateCoupon({
    coupon: { ...terms, redemptionCount: 0 },
    code: terms.code,
    merchandiseSubtotalCents,
    now,
  });
  if (!result.ok || result.discountCents !== expectedDiscountCents || !Number.isFinite(now.getTime())) return null;

  const termsKey = createHash("sha256").update(JSON.stringify({
    terms, merchandiseSubtotalCents, expectedDiscountCents,
  })).digest("hex");
  const expiry = terms.expiresAt?.getTime();
  const expiresAtExclusive = expiry === undefined ? null : new Date(expiry +
    (expiry % 86400000 === 0 ? 86400000 : 0));
  // Check time again in Mongo at the atomic write boundary.
  const timePredicates = [
    ...(terms.startsAt ? [{ $lte: [terms.startsAt, "$$NOW"] }] : []),
    ...(expiresAtExclusive ? [{ $lt: ["$$NOW", expiresAtExclusive] }] : []),
  ];
  const currentHolds = { $size: { $ifNull: ["$reservations", []] } };
  const usedAndHeld = { $add: ["$redemptionCount", currentHolds] };
  return {
    termsKey,
    filter: {
      ...terms,
      isActive: true,
      redeemedAttemptIds: { $ne: attemptId },
      "reservations.attemptId": { $ne: attemptId },
      $expr: { $and: [
        ...timePredicates,
        { $lt: [currentHolds, 500] },
        { $or: [
          { $eq: ["$usageLimit", null] },
          { $lt: [usedAndHeld, "$usageLimit"] },
        ] },
      ] },
    },
    update: { $push: { reservations: { attemptId, expiresAt: holdUntil, termsKey } } },
  };
}

/** All protected terms and live hold/count conditions are checked in the
 * write predicate, NOT just against an earlier read of the coupon.
 * Pausing/reactivating and description edits leave existing payments alone.
 */
export function buildCouponEditFilter(previous: CouponTerms, next: CouponTerms) {
  const changed = JSON.stringify(financialTerms(previous)) !== JSON.stringify(financialTerms(next));
  const coreChanged = previous.code !== next.code ||
    previous.discountType !== next.discountType || previous.amount !== next.amount;
  return {
    ...previous,
    ...(changed ? { "reservations.0": { $exists: false } } : {}),
    ...(coreChanged ? { redemptionCount: 0 } : {}),
    ...(next.usageLimit !== null ? { $expr: {
      $lte: [{ $add: ["$redemptionCount", { $size: { $ifNull: ["$reservations", []] } }] }, next.usageLimit],
    } } : {}),
  };
}
