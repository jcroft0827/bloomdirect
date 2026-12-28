export type BloomWebsiteBillingPeriod = "monthly" | "annual";

export const BLOOM_WEBSITE_MONTHLY_PRICE_CENTS = 12_900;
export const BLOOM_WEBSITE_ANNUAL_PRICE_CENTS = 134_900;

export const BLOOM_WEBSITE_ANNUAL_SAVINGS_CENTS =
  BLOOM_WEBSITE_MONTHLY_PRICE_CENTS * 12 -
  BLOOM_WEBSITE_ANNUAL_PRICE_CENTS;

export function bloomWebsitePriceId(
  billingPeriod: BloomWebsiteBillingPeriod,
) {
  return billingPeriod === "annual"
    ? process.env.BLOOMWEBSITES_STRIPE_ANNUAL_PRICE_ID || ""
    : process.env.BLOOMWEBSITES_STRIPE_MONTHLY_PRICE_ID || "";
}

export function billingPeriodFromBloomWebsitePriceId(
  priceId: string | null | undefined,
): BloomWebsiteBillingPeriod | null {
  if (!priceId) return null;

  if (
    process.env.BLOOMWEBSITES_STRIPE_MONTHLY_PRICE_ID &&
    priceId === process.env.BLOOMWEBSITES_STRIPE_MONTHLY_PRICE_ID
  ) {
    return "monthly";
  }

  if (
    process.env.BLOOMWEBSITES_STRIPE_ANNUAL_PRICE_ID &&
    priceId === process.env.BLOOMWEBSITES_STRIPE_ANNUAL_PRICE_ID
  ) {
    return "annual";
  }

  return null;
}

export function bloomWebsiteSubscriptionHasAccess(
  status: string | null | undefined,
) {
  return (
    status === "active" ||
    status === "trialing" ||
    status === "past_due"
  );
}

/** Launch offer: Dec 28, 2026 through Feb 14, 2027, Eastern Standard Time. */
export const BLOOM_WEBSITE_INTRO_ANNUAL_PRICE_CENTS = 99_900;
export const BLOOM_WEBSITE_INTRO_ANNUAL_DISCOUNT_CENTS =
  BLOOM_WEBSITE_ANNUAL_PRICE_CENTS - BLOOM_WEBSITE_INTRO_ANNUAL_PRICE_CENTS;
export const BLOOM_WEBSITE_INTRO_START_MS = Date.parse("2026-12-28T05:00:00.000Z");
export const BLOOM_WEBSITE_INTRO_END_MS = Date.parse("2027-02-15T05:00:00.000Z");
export const BLOOM_WEBSITE_INTRO_QUOTE_ID = "launch-2026-annual";
export const BLOOM_WEBSITE_INTRO_SESSION_SECONDS = 60 * 60;

export type IntroOfferBillingHistory = {
  subscriptionId?: string | null;
  status?: string | null;
  startedAt?: Date | string | null;
  introOfferUnavailableAt?: Date | string | null;
  introOfferRedeemedAt?: Date | string | null;
};

export function subscriptionHistoryBlocksIntro(billing: IntroOfferBillingHistory = {}) {
  if (billing.startedAt || billing.introOfferUnavailableAt || billing.introOfferRedeemedAt) return true;
  // An initial incomplete/incomplete_expired subscription has not successfully
  // activated. Allow retry after provider-confirmed expiration. Other statuses
  // (including canceled or unknown legacy records) are conservatively ineligible.
  if (billing.status === "incomplete" || billing.status === "incomplete_expired") return false;
  return Boolean(billing.subscriptionId || billing.status);
}

export function introOfferWindowOpen(nowMs: number) {
  return nowMs >= BLOOM_WEBSITE_INTRO_START_MS && nowMs < BLOOM_WEBSITE_INTRO_END_MS;
}

export type BloomWebsiteCheckoutQuote = {
  id: "standard-monthly" | "standard-annual" | typeof BLOOM_WEBSITE_INTRO_QUOTE_ID;
  billingPeriod: BloomWebsiteBillingPeriod;
  firstChargeCents: number;
  renewalCents: number;
  discountCents: number;
};

export function bloomWebsiteCheckoutQuote({
  billingPeriod, billing = {}, nowMs = Date.now(), isolatedTestOverride = false,
}: {
  billingPeriod: BloomWebsiteBillingPeriod;
  billing?: IntroOfferBillingHistory;
  nowMs?: number;
  /** Only pass true after server-side test-key AND isolated DB verification. */
  isolatedTestOverride?: boolean;
}): BloomWebsiteCheckoutQuote {
  if (billingPeriod === "monthly") {
    return {
      id: "standard-monthly", billingPeriod,
      firstChargeCents: BLOOM_WEBSITE_MONTHLY_PRICE_CENTS,
      renewalCents: BLOOM_WEBSITE_MONTHLY_PRICE_CENTS, discountCents: 0,
    };
  }
  const intro = !subscriptionHistoryBlocksIntro(billing) &&
    (introOfferWindowOpen(nowMs) || isolatedTestOverride);
  return {
    id: intro ? BLOOM_WEBSITE_INTRO_QUOTE_ID : "standard-annual",
    billingPeriod,
    firstChargeCents: intro ? BLOOM_WEBSITE_INTRO_ANNUAL_PRICE_CENTS : BLOOM_WEBSITE_ANNUAL_PRICE_CENTS,
    renewalCents: BLOOM_WEBSITE_ANNUAL_PRICE_CENTS,
    discountCents: intro ? BLOOM_WEBSITE_INTRO_ANNUAL_DISCOUNT_CENTS : 0,
  };
}

/** The client only acknowledges the server quote; it cannot select a discount. */
export function checkoutQuoteAcknowledged(
  quote: BloomWebsiteCheckoutQuote,
  body: { expectedQuoteId?: unknown; expectedFirstChargeCents?: unknown; expectedRenewalCents?: unknown },
) {
  return body.expectedQuoteId === quote.id &&
    body.expectedFirstChargeCents === quote.firstChargeCents &&
    body.expectedRenewalCents === quote.renewalCents;
}

/** A returned or recovered checkout must expose the exact verified base and discount. */
export function checkoutSessionMatchesQuote(
  quote: BloomWebsiteCheckoutQuote,
  session: {
    metadata?: Record<string, string> | null;
    currency?: string | null;
    amount_subtotal?: number | null;
    total_details?: { amount_discount: number } | null;
  },
) {
  return session.metadata?.billingQuoteId === quote.id &&
    session.currency === "usd" &&
    session.amount_subtotal === quote.renewalCents &&
    session.total_details?.amount_discount === quote.discountCents;
}

/** Validate the actual configured Stripe Price before allowing a charge. */
export function checkoutPriceMatchesQuote(
  quote: BloomWebsiteCheckoutQuote,
  price: {
    active: boolean; livemode: boolean; currency: string; unit_amount: number | null;
    type: string; billing_scheme: string;
    recurring?: { interval: string; interval_count: number; usage_type: string; trial_period_days?: number | null } | null;
  },
  live: boolean,
) {
  return price.active && price.livemode === live && price.currency === "usd" &&
    price.unit_amount === quote.renewalCents && price.type === "recurring" &&
    price.billing_scheme === "per_unit" &&
    price.recurring?.interval === (quote.billingPeriod === "annual" ? "year" : "month") &&
    price.recurring.interval_count === 1 && price.recurring.usage_type === "licensed" &&
    !price.recurring.trial_period_days;
}

/** Restrict the first invoice discount to exactly the intended product/mode. */
export function introCouponMatchesOffer(
  coupon: {
    valid: boolean; livemode: boolean; currency: string | null;
    amount_off: number | null; percent_off: number | null;
    duration: string; applies_to?: { products: string[] } | null;
    redeem_by: number | null;
  },
  productId: string, live: boolean, sessionExpiresAt: number,
) {
  return coupon.valid && coupon.livemode === live && coupon.currency === "usd" &&
    coupon.amount_off === BLOOM_WEBSITE_INTRO_ANNUAL_DISCOUNT_CENTS &&
    coupon.percent_off === null && coupon.duration === "once" &&
    Boolean(productId) && coupon.applies_to?.products.length === 1 &&
    coupon.applies_to.products[0] === productId &&
    // Optionally enforce the provider-side deadline. An already issued offer
    // checkout may finish within its 60-minute lifetime after the window ends.
    (coupon.redeem_by === null || coupon.redeem_by >= sessionExpiresAt);
}
