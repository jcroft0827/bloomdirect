import { timingSafeEqual } from "node:crypto";

/** Fail closed: deployed builds cannot use development payment capabilities. */
export function isDevelopmentCheckout(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "development" &&
    (!env.VERCEL_ENV || env.VERCEL_ENV === "development");
}

export function isStripeTestCheckout(env: NodeJS.ProcessEnv = process.env): boolean {
  return isDevelopmentCheckout(env) && /^sk_test_[A-Za-z0-9]+$/.test(env.STRIPE_SECRET_KEY ?? "");
}

export function isStripeLiveCheckout(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "production" &&
    (!env.VERCEL_ENV || env.VERCEL_ENV === "production") &&
    /^(?:sk|rk)_live_[A-Za-z0-9]+$/.test(env.STRIPE_SECRET_KEY ?? "");
}

export type CheckoutPaymentMode = "sandbox" | "live";

/** Independent release switch; turning on coupons never opens publishing or sandbox access. */
export function isLiveCouponRedemptionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isStripeLiveCheckout(env) && env.BLOOM_LIVE_COUPON_REDEMPTION === "true";
}

/** Mode must come from the trusted checkout authorization decision. */
export function canRedeemCheckoutCoupon(
  mode: CheckoutPaymentMode | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (mode === "sandbox" && isStripeTestCheckout(env)) ||
    (mode === "live" && isLiveCouponRedemptionEnabled(env));
}

/** BloomWebsite payment creation currently charges USD; zero-dollar orders are not supported. */
export function meetsUsdCheckoutMinimum(totalCents: number): boolean {
  return Number.isSafeInteger(totalCents) && totalCents >= 50;
}

/** Explain a non-live storefront denial without mislabeling live payment failures. */
export function checkoutPaymentUnavailableMessage(status?: string): string {
  return status === "preview" || status === "paused"
    ? "Payments are only available for live websites."
    : "Payments are not available for this storefront.";
}

/** Owner access is separate from the permission to initiate payment. */
export function resolveCheckoutPaymentMode({
  provider, status, domainVerified, hostMatches, sandboxAuthorized,
  env = process.env,
}: {
  provider: string;
  status?: string;
  domainVerified?: boolean;
  hostMatches: boolean;
  sandboxAuthorized: boolean;
  env?: NodeJS.ProcessEnv;
}): CheckoutPaymentMode | null {
  if (provider !== "stripe" || status === "paused") return null;
  if (isStripeTestCheckout(env) && sandboxAuthorized && (status === "preview" || status === "live")) return "sandbox";
  if (isStripeLiveCheckout(env) && status === "live" && domainVerified === true && hostMatches) return "live";
  return null;
}

export function couponSandboxEnvironmentReady(env: NodeJS.ProcessEnv = process.env): boolean {
  return isStripeTestCheckout(env) && (env.BLOOM_COUPON_SANDBOX_TOKEN?.length ?? 0) >= 32;
}

export function authorizeSandboxToken({ token, paymentProvider, databaseReady, env = process.env }: {
  token: string; paymentProvider: string; databaseReady: boolean; env?: NodeJS.ProcessEnv;
}): boolean {
  if (paymentProvider !== "stripe" || !databaseReady || !couponSandboxEnvironmentReady(env)) return false;
  const expected = Buffer.from(env.BLOOM_COUPON_SANDBOX_TOKEN ?? "", "utf8");
  const supplied = Buffer.from(token, "utf8");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function isApprovedSandboxDatabase({ mongoUri, databaseName, connected }: {
  mongoUri?: string; databaseName?: string; connected: boolean;
}): boolean {
  if (!connected || !mongoUri || !databaseName) return false;
  try {
    const url = new URL(mongoUri);
    const configuredDatabase = decodeURIComponent(url.pathname.slice(1));
    const isKnownTestCluster =
      url.protocol === "mongodb+srv:" &&
      url.hostname.toLowerCase() === "cluster0.rmbl0eo.mongodb.net";
    if (!isKnownTestCluster) return false;
    if (configuredDatabase && configuredDatabase !== databaseName) return false;
    return databaseName === "BloomDirectDev" ||
      (databaseName === "test" && configuredDatabase === "");
  } catch {
    return false;
  }
}

/** Time-window override for platform subscription testing only, never deployable. */
export function isLocalIntroOfferTest(
  databaseReady: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return databaseReady && isStripeTestCheckout(env) &&
    env.BLOOMWEBSITES_TEST_INTRO_OFFER === "true";
}
