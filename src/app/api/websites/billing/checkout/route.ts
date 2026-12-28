import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { areNewBloomWebsiteActivationsPaused, WEBSITE_ACTIVATION_PAUSED_MESSAGE } from "@/lib/prelaunchHold";
import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import authOptions from "@/lib/auth";
import {
  bloomWebsitePriceId, bloomWebsiteSubscriptionHasAccess,
  bloomWebsiteCheckoutQuote, checkoutQuoteAcknowledged, checkoutPriceMatchesQuote,
  checkoutSessionMatchesQuote, introCouponMatchesOffer, subscriptionHistoryBlocksIntro,
  BLOOM_WEBSITE_INTRO_SESSION_SECONDS, type BloomWebsiteBillingPeriod,
} from "@/lib/bloom-websites/billing/plans";
import { billingSnapshotFilter, clearPendingCheckout, subscriptionIsTerminal } from "@/lib/bloom-websites/billing/subscriptionActivationPolicy";
import { isBloomWebsiteSubscription, syncBloomWebsiteSubscription } from "@/lib/bloom-websites/billing/syncBloomWebsiteSubscription";
import { isApprovedSandboxDatabase, isLocalIntroOfferTest, isStripeLiveCheckout, isStripeTestCheckout } from "@/lib/bloom-websites/payments/checkoutPaymentPolicy";
import { connectToDB } from "@/lib/mongoose";
import { stripe } from "@/lib/stripe/stripe";
import BloomWebsite from "@/models/BloomWebsite";
import Shop from "@/models/Shop";

export const runtime = "nodejs";

function json(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
function conflict(error: string, code = "CHECKOUT_PENDING") {
  return json({ error, code }, 409);
}
function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id || "";
}

export async function POST(request: Request) {
  if (areNewBloomWebsiteActivationsPaused()) {
    return json({ error: WEBSITE_ACTIVATION_PAUSED_MESSAGE, code: "WEBSITE_ACTIVATION_PAUSED" }, 503);
  }
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) return json({ error: "Unauthorized." }, 401);

    const body = await request.json().catch(() => ({}));
    const websiteId = typeof body?.websiteId === "string" ? body.websiteId.trim() : "";
    if (!mongoose.isValidObjectId(websiteId)) return json({ error: "A BloomWebsite is required." }, 400);
    if (body?.billingPeriod !== "monthly" && body?.billingPeriod !== "annual") {
      return json({ error: "Choose monthly or annual billing." }, 400);
    }
    const billingPeriod: BloomWebsiteBillingPeriod = body.billingPeriod;
    const priceId = bloomWebsitePriceId(billingPeriod);
    if (!priceId) return json({ error: "BloomWebsites billing is not configured." }, 500);

    if (!isStripeLiveCheckout() && !isStripeTestCheckout()) {
      return json({ error: "Subscription checkout is unavailable in this environment." }, 503);
    }
    await connectToDB();
    const sandboxDatabaseReady = isStripeTestCheckout() && isApprovedSandboxDatabase({
      mongoUri: process.env.MONGODB_URI,
      databaseName: mongoose.connection.name,
      connected: mongoose.connection.readyState === 1,
    });
    if (isStripeTestCheckout() && !sandboxDatabaseReady) {
      return json({ error: "Subscription testing requires the isolated development database." }, 503);
    }

    const [website, shop] = await Promise.all([
      BloomWebsite.findOne({ _id: websiteId, shop: session.user.id }).lean<any>(),
      Shop.findById(session.user.id).select("_id businessName email isSuspended stripe.customerId").lean<any>(),
    ]);
    if (!website || !shop) return json({ error: "BloomWebsite or shop could not be found." }, 404);
    if (shop.isSuspended) return json({ error: "Suspended shops cannot activate BloomWebsites billing." }, 403);

    const scope = { _id: website._id, shop: shop._id };
    const billing = website.billing || {};
    const metadata = { product: "bloomwebsites", shopId: String(shop._id), websiteId: String(website._id) };
    if (bloomWebsiteSubscriptionHasAccess(billing.status)) {
      return conflict("This BloomWebsite already has an active subscription. Use Manage Billing.", "ALREADY_SUBSCRIBED");
    }

    const isolatedTestOverride = isLocalIntroOfferTest(sandboxDatabaseReady);
    const getQuote = () => bloomWebsiteCheckoutQuote({ billingPeriod, billing, isolatedTestOverride });
    const quote = getQuote();
    if (!checkoutQuoteAcknowledged(quote, body)) {
      return conflict("The available subscription price has changed. Refresh the page and confirm your plan before continuing.", "BILLING_QUOTE_CHANGED");
    }

    if (billing.pendingCheckoutId) {
      const attemptId = billing.pendingCheckoutId;
      let sessionId = billing.pendingCheckoutSessionId;
      if (!sessionId && billing.customerId) {
        // Positive recovery only: never interpret an empty list as proof
        // that the original request did not reach Stripe.
        const candidates: string[] = [];
        const recent = await stripe.checkout.sessions.list({
          customer: billing.customerId, limit: 100,
        });
        for (const candidate of recent.data) {
          if (candidate.metadata?.activationAttemptId === attemptId &&
              candidate.metadata?.websiteId === metadata.websiteId &&
              candidate.metadata?.shopId === metadata.shopId &&
              candidate.metadata?.product === metadata.product &&
              candidate.mode === "subscription") candidates.push(candidate.id);
          if (candidates.length > 1) break;
        }
        if (candidates.length === 1) {
          const recovered = await BloomWebsite.updateOne({
            ...scope, ...billingSnapshotFilter(billing),
          }, { $set: { "billing.pendingCheckoutSessionId": candidates[0] } });
          if (recovered.matchedCount === 1) sessionId = candidates[0];
        }
      }
      if (!sessionId) {
        return conflict("Subscription checkout is being prepared or needs verification. Please try again shortly; contact support if it continues.");
      }
      let pending = await stripe.checkout.sessions.retrieve(sessionId);
      const matches = () => pending.metadata?.activationAttemptId === attemptId &&
        pending.metadata?.websiteId === metadata.websiteId &&
        pending.metadata?.shopId === metadata.shopId &&
        pending.metadata?.product === metadata.product &&
        stripeId(pending.customer) === billing.customerId && pending.mode === "subscription";
      if (!matches()) return conflict("The existing checkout needs verification. Please contact support.");
      if (pending.status === "open" && billing.pendingCheckoutPeriod === billingPeriod &&
          billing.pendingCheckoutQuoteId === quote.id && checkoutSessionMatchesQuote(quote, pending)) {
        return pending.url ? json({ url: pending.url }) : conflict("The existing checkout needs verification.");
      }
      if (pending.status === "open") {
        // Switching plans or a changed/mismatched quote first invalidates the
        // old link. If payment wins
        // the race, expiration fails and no replacement may be created.
        try {
          pending = await stripe.checkout.sessions.expire(pending.id);
        } catch {
          pending = await stripe.checkout.sessions.retrieve(pending.id);
        }
        if (!matches()) return conflict("The existing checkout needs verification.");
      }
      const pendingSubscriptionId = stripeId(pending.subscription);
      if (pendingSubscriptionId) {
        const subscription = await stripe.subscriptions.retrieve(pendingSubscriptionId);
        if (!isBloomWebsiteSubscription(subscription) ||
            subscription.metadata?.activationAttemptId !== attemptId ||
            stripeId(subscription.customer) !== billing.customerId) {
          return conflict("The existing subscription needs verification.");
        }
        await syncBloomWebsiteSubscription(subscription);
        if (!subscriptionIsTerminal(subscription.status)) {
          return conflict("Your existing subscription is being processed. Refresh this page or use Manage Billing.");
        }
      }
      if (pending.status !== "expired" && !(pending.status === "complete" && pendingSubscriptionId)) {
        return conflict("Your existing checkout is being processed. Refresh this page or contact support.");
      }
      // Only Stripe-confirmed expiration or completion with a terminal
      // subscription permits removing the precise claim.
      await BloomWebsite.updateOne({
        ...scope, "billing.pendingCheckoutId": attemptId,
        "billing.pendingCheckoutSessionId": pending.id,
      }, { $set: clearPendingCheckout });
      return conflict("The previous checkout is closed. Click Activate again to start the selected plan.", "CHECKOUT_EXPIRED");
    }

    // Even a non-entitled subscription can still be chargeable/recoverable.
    // Never replace one based on a cached status or an unsuccessful API read.
    if (billing.subscriptionId) {
      const existing = await stripe.subscriptions.retrieve(billing.subscriptionId);
      if (!isBloomWebsiteSubscription(existing) || stripeId(existing.customer) !== billing.customerId ||
          (existing.metadata?.websiteId && existing.metadata.websiteId !== metadata.websiteId) ||
          (existing.metadata?.shopId && existing.metadata.shopId !== metadata.shopId)) {
        return conflict("The existing subscription needs verification. Please contact support.");
      }
      if (!subscriptionIsTerminal(existing.status) || !subscriptionIsTerminal(billing.status)) {
        await syncBloomWebsiteSubscription(existing);
        return conflict("A subscription already exists or its status has changed. Refresh the page and use Manage Billing if needed.");
      }
    } else if (billing.status && !subscriptionIsTerminal(billing.status)) {
      return conflict("The existing billing record needs verification. Please contact support.");
    }

    const appUrl = process.env.NODE_ENV === "production" ? process.env.NEXT_PUBLIC_URL : process.env.NEXT_PUBLIC_APP_URL;
    const normalizedAppUrl = appUrl?.replace(/\/$/, "");
    if (!normalizedAppUrl) return json({ error: "The application URL is not configured." }, 500);

    const attemptId = randomUUID();
    const claim = await BloomWebsite.updateOne({
      ...scope, ...billingSnapshotFilter(billing),
    }, { $set: {
      "billing.pendingCheckoutId": attemptId,
      "billing.pendingCheckoutPeriod": billingPeriod,
      "billing.pendingCheckoutAt": new Date(),
      "billing.pendingCheckoutSessionId": "",
      "billing.pendingCheckoutQuoteId": quote.id,
      ...(!billing.introOfferUnavailableAt && subscriptionHistoryBlocksIntro(billing)
        ? { "billing.introOfferUnavailableAt": new Date() } : {}),
    } });
    if (claim.matchedCount !== 1) {
      return conflict("Subscription checkout changed while you were opening it. Please try again.");
    }

    // From this point only the holder can initiate Stripe Checkout.
    let sessionCreationStarted = false;
    try {
      let customerId = billing.customerId || shop.stripe?.customerId || "";
      if (customerId) {
        try {
          const existing = await stripe.customers.retrieve(customerId);
          if (existing.deleted) customerId = "";
        } catch (error: any) {
          if (error?.type !== "StripeInvalidRequestError" || error?.code !== "resource_missing") throw error;
          customerId = "";
        }
      }
      if (!customerId) {
        // A previously linked subscription must never silently switch customers.
        if (billing.subscriptionId) throw new Error("Linked Stripe customer is unavailable.");
        const customer = await stripe.customers.create({
          email: shop.email, name: shop.businessName, metadata: { shopId: metadata.shopId },
        }, { idempotencyKey: `bloomwebsites-customer-${attemptId}` });
        customerId = customer.id;
        await Shop.updateOne({
          _id: shop._id,
          "stripe.customerId": shop.stripe?.customerId === undefined ? { $exists: false } : shop.stripe.customerId,
        }, { $set: { "stripe.customerId": customerId } });
      }
      const saved = await BloomWebsite.updateOne({
        ...scope, "billing.pendingCheckoutId": attemptId,
      }, { $set: { "billing.customerId": customerId } });
      if (saved.matchedCount !== 1) throw new Error("Checkout claim changed before Stripe creation.");

      // Verify the configured recurring Price and, for eligible annual
      // subscriptions, the one-time Stripe coupon. Never silently fall back to
      // charging the regular rate when introductory billing is misconfigured.
      const price = await stripe.prices.retrieve(priceId);
      if (!checkoutPriceMatchesQuote(quote, price, isStripeLiveCheckout())) {
        throw new Error("Configured BloomWebsites price does not match the agreed quote.");
      }
      let couponId = "";
      let introExpiresAt: number | undefined;
      if (quote.discountCents > 0) {
        couponId = process.env.BLOOMWEBSITES_STRIPE_INTRO_ANNUAL_COUPON_ID?.trim() || "";
        if (!couponId) throw new Error("BloomWebsites introductory Stripe coupon is not configured.");
        const coupon = await stripe.coupons.retrieve(couponId, { expand: ["applies_to"] });
        introExpiresAt = Math.floor(Date.now() / 1000) + BLOOM_WEBSITE_INTRO_SESSION_SECONDS;
        if (!introCouponMatchesOffer(coupon, stripeId(price.product), isStripeLiveCheckout(), introExpiresAt)) {
          throw new Error("Configured BloomWebsites introductory coupon is invalid.");
        }
      }
      // Recheck the window immediately before engaging Stripe. The original
      // client acknowledgement never authorizes a different price.
      if (getQuote().id !== quote.id) {
        await BloomWebsite.updateOne({
          ...scope, "billing.pendingCheckoutId": attemptId,
        }, { $set: clearPendingCheckout });
        return conflict("The available subscription price has changed. Refresh the page to continue.", "BILLING_QUOTE_CHANGED");
      }

      const attemptMetadata = { ...metadata, billingPeriod, activationAttemptId: attemptId, billingQuoteId: quote.id };
      sessionCreationStarted = true;
      const checkout = await stripe.checkout.sessions.create({
        mode: "subscription",
        customer: customerId,
        automatic_tax: { enabled: true },
        adaptive_pricing: { enabled: false },
        billing_address_collection: "required",
        customer_update: { address: "auto" },
        line_items: [{ price: priceId, quantity: 1 }],
        client_reference_id: metadata.websiteId,
        metadata: attemptMetadata,
        subscription_data: { metadata: attemptMetadata },
        success_url: `${normalizedAppUrl}/dashboard/websites/launch?website=${encodeURIComponent(metadata.websiteId)}&billing=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${normalizedAppUrl}/dashboard/websites/launch?website=${encodeURIComponent(metadata.websiteId)}&billing=canceled`,
        ...(couponId ? {
          discounts: [{ coupon: couponId }],
          expires_at: introExpiresAt,
        } : { allow_promotion_codes: false }),
      }, { idempotencyKey: `bloomwebsites-checkout-${attemptId}` });

      const linked = await BloomWebsite.updateOne({
        ...scope, "billing.pendingCheckoutId": attemptId,
      }, { $set: { "billing.pendingCheckoutSessionId": checkout.id } });
      if (linked.matchedCount !== 1 || !checkout.url) {
        return conflict("Checkout was created but needs verification. Refresh this page or contact support.");
      }
      // Stripe must actually reflect the agreed discount and regular base price.
      // Do not expose a mispriced payment link. Keep the claim unless Stripe
      // confirms that the exact session has been safely expired.
      if (!checkoutSessionMatchesQuote(quote, checkout)) {
        const closed = await stripe.checkout.sessions.expire(checkout.id);
        if (closed.status === "expired" && !closed.subscription) {
          await BloomWebsite.updateOne({
            ...scope, "billing.pendingCheckoutId": attemptId,
            "billing.pendingCheckoutSessionId": checkout.id,
          }, { $set: clearPendingCheckout });
        }
        return json({ error: "The checkout price could not be verified. No checkout link was opened. Please contact support." }, 503);
      }
      return json({ url: checkout.url });
    } catch (error) {
      // Only release when this process KNOWS Stripe Checkout was never called.
      // An ambiguous provider response retains the durable claim for review.
      if (!sessionCreationStarted) {
        await BloomWebsite.updateOne({
          ...scope, "billing.pendingCheckoutId": attemptId,
        }, { $set: clearPendingCheckout });
      }
      throw error;
    }
  } catch (error) {
    console.error("BLOOMWEBSITES SUBSCRIPTION CHECKOUT ERROR:", error);
    return json({ error: "Unable to start BloomWebsites checkout. Please try again or contact support." }, 500);
  }
}
