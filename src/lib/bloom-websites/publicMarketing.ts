import { areNewBloomWebsiteActivationsPaused } from "@/lib/prelaunchHold";
import {
  BLOOM_WEBSITE_ANNUAL_PRICE_CENTS,
  BLOOM_WEBSITE_ANNUAL_SAVINGS_CENTS,
  BLOOM_WEBSITE_INTRO_ANNUAL_DISCOUNT_CENTS,
  BLOOM_WEBSITE_INTRO_ANNUAL_PRICE_CENTS,
  BLOOM_WEBSITE_INTRO_END_MS,
  BLOOM_WEBSITE_MONTHLY_PRICE_CENTS,
  introOfferWindowOpen,
} from "@/lib/bloom-websites/billing/plans";

const dollars = (cents: number) => new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", maximumFractionDigits: 0,
}).format(cents / 100);

/** Public, informational pricing. Actual checkout eligibility remains server-controlled. */
export function getPublicBloomWebsiteMarketing(nowMs = Date.now()) {
  const paused = areNewBloomWebsiteActivationsPaused();
  const introOpen = introOfferWindowOpen(nowMs);
  const monthly = dollars(BLOOM_WEBSITE_MONTHLY_PRICE_CENTS);
  const annual = dollars(BLOOM_WEBSITE_ANNUAL_PRICE_CENTS);
  const intro = dollars(BLOOM_WEBSITE_INTRO_ANNUAL_PRICE_CENTS);
  const discount = dollars(BLOOM_WEBSITE_INTRO_ANNUAL_DISCOUNT_CENTS);
  const endDate = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", month: "long", day: "numeric", year: "numeric",
  }).format(new Date(BLOOM_WEBSITE_INTRO_END_MS - 1));
  const deadlineTerms = `Start checkout by ${endDate} (Eastern time) and complete it within the one-hour checkout session. Applicable subscription taxes may apply.`;
  const eligibility = `Eligible first-time annual subscribers only. ${deadlineTerms}`;
  const status = paused
    ? "Build and preview for free. New subscriptions and first-time publishing are temporarily paused."
    : "New subscriptions and publishing are open. Build and preview for free, then activate when your website is ready.";
  const regularPricing = `BloomWebsites Standard is ${monthly}/month or ${annual}/year.`;
  const offerDescription = introOpen
    ? `${paused ? "When subscriptions open, eligible" : "Eligible"} first-time annual subscribers can pay ${intro} for the first year, then ${annual}/year unless canceled. ${deadlineTerms}`
    : "";
  return {
    paused, introOpen, monthly, annual, intro, discount, endDate, eligibility, status,
    annualSavings: dollars(BLOOM_WEBSITE_ANNUAL_SAVINGS_CENTS),
    regularPricing, offerDescription,
  };
}

export type PublicBloomWebsiteMarketing = ReturnType<typeof getPublicBloomWebsiteMarketing>;
