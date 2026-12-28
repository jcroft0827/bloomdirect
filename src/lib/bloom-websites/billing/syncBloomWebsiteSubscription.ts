import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import BloomWebsite from "@/models/BloomWebsite";
import { stripe } from "@/lib/stripe/stripe";
import {
  billingPeriodFromBloomWebsitePriceId,
  bloomWebsiteSubscriptionHasAccess,
  BLOOM_WEBSITE_INTRO_QUOTE_ID,
  subscriptionHistoryBlocksIntro,
} from "./plans";
import {
  billingSnapshotFilter,
  clearPendingCheckout,
  subscriptionBindingAllowed,
  subscriptionIsTerminal,
} from "./subscriptionActivationPolicy";

function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id || "";
}

export function isBloomWebsiteSubscription(subscription: Stripe.Subscription) {
  if (subscription.metadata?.product === "bloomwebsites") return true;
  return billingPeriodFromBloomWebsitePriceId(subscription.items.data[0]?.price?.id) !== null;
}

/**
 * Stripe events are triggers, not current subscription state. Read the local
 * snapshot BEFORE retrieving Stripe, then compare-and-set; on a conflict read
 * both again. Never bind an unrelated or superseded subscription.
 */
export async function syncBloomWebsiteSubscription(eventSubscription: Stripe.Subscription) {
  const id = eventSubscription.id;
  const metadata = eventSubscription.metadata || {};
  for (let retry = 0; retry < 4; retry++) {
    const website = await BloomWebsite.findOne({ "billing.subscriptionId": id }).lean<any>();
    const target = website || (
      metadata.websiteId && metadata.shopId
        ? await BloomWebsite.findOne({ _id: metadata.websiteId, shop: metadata.shopId }).lean<any>()
        : null
    );
    if (!target) return null;

    const subscription = await stripe.subscriptions.retrieve(id);
    const priceId = subscription.items.data[0]?.price?.id || "";
    const billingPeriod = billingPeriodFromBloomWebsitePriceId(priceId);
    const customerId = stripeId(subscription.customer);
    const currentMetadata = subscription.metadata || {};
    const billing = target.billing || {};
    // Known prices only: no entitlement from arbitrary metadata or another product.
    if (!billingPeriod || subscription.items.data.length !== 1 ||
        (currentMetadata.product && currentMetadata.product !== "bloomwebsites") ||
        (currentMetadata.websiteId && currentMetadata.websiteId !== String(target._id)) ||
        (currentMetadata.shopId && currentMetadata.shopId !== String(target.shop)) ||
        !subscriptionBindingAllowed({
          billing, subscriptionId: id, customerId,
          attemptId: currentMetadata.activationAttemptId,
        }) ||
        (billing.subscriptionId !== id &&
          (currentMetadata.product !== "bloomwebsites" ||
           currentMetadata.websiteId !== String(target._id) ||
           currentMetadata.shopId !== String(target.shop)))) {
      console.warn("Ignoring unmatched BloomWebsites subscription", { subscriptionId: id });
      return null;
    }

    const hasAccess = bloomWebsiteSubscriptionHasAccess(subscription.status);
    const now = new Date();
    const set: Record<string, unknown> = {
      "billing.customerId": customerId,
      "billing.subscriptionId": id,
      "billing.status": subscription.status,
      "billing.priceId": priceId,
      "billing.billingPeriod": billingPeriod,
      "billing.cancelAtPeriodEnd": subscription.cancel_at_period_end,
      "billing.lastSyncedAt": now,
      "billing.syncRevision": randomUUID(),
    };
    if (hasAccess && !billing.startedAt) set["billing.startedAt"] = now;
    // Keep historical evidence even if the first observed event is canceled.
    // Initial unpaid incomplete/incomplete_expired statuses do not consume eligibility.
    if (!billing.introOfferUnavailableAt && (
      subscriptionHistoryBlocksIntro(billing) ||
      subscriptionHistoryBlocksIntro({ subscriptionId: id, status: subscription.status })
    )) set["billing.introOfferUnavailableAt"] = now;

    // The discount itself is provider-controlled. Record the linked promotional
    // subscription for support/history only after the matching claim gains access.
    if (hasAccess && !billing.introOfferRedeemedAt &&
        billing.pendingCheckoutId &&
        billing.pendingCheckoutId === currentMetadata.activationAttemptId &&
        billing.pendingCheckoutQuoteId === BLOOM_WEBSITE_INTRO_QUOTE_ID &&
        currentMetadata.billingQuoteId === BLOOM_WEBSITE_INTRO_QUOTE_ID) {
      set["billing.introOfferRedeemedAt"] = now;
      set["billing.introOfferSubscriptionId"] = id;
    }
    if (subscriptionIsTerminal(subscription.status)) {
      set["billing.endedAt"] = billing.subscriptionId === id && billing.endedAt ? billing.endedAt : now;
    } else if (hasAccess) {
      set["billing.endedAt"] = null;
      if (billing.pendingCheckoutId && billing.pendingCheckoutId === currentMetadata.activationAttemptId) {
        Object.assign(set, clearPendingCheckout);
      }
    }
    // Never automatically republish after payment recovery.
    if (!hasAccess && target.status === "live") {
      set.status = "paused";
      set.pauseReason = "billing";
    }
    const updated = await BloomWebsite.findOneAndUpdate({
      _id: target._id, shop: target.shop, status: target.status,
      ...billingSnapshotFilter(billing),
    }, { $set: set }, { new: true });
    if (updated) return updated;
  }
  // Let Stripe retry instead of acknowledging a write that did not occur.
  throw new Error("BloomWebsites subscription changed concurrently; retry synchronization.");
}
