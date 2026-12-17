# Checkout message follow-up — December 16, 2026

Requires the previously installed December 16 checkout security patch. Extract into the project root after stopping the local server; replace matching files. Preserve unrelated local changes. No dependencies or environment changes.

## Changes
Preview/paused website payment denials now say “Payments are only available for live websites.” Live-site and unknown-status failures retain the existing generic message. Both server-side denial locations use the same helper. Authorization, HTTP status, error code, Stripe, coupon, publishing and billing behavior are unchanged.

## Verification
All 39 targeted tests passed in the audit container (Node 22.16.0). Local project type-check and Next.js build/browser retest remain required. With the isolated dev database and Stripe test configuration, run `npx --no-install tsc --noEmit`, `node --experimental-strip-types --test tests/checkout-payment-policy.test.mjs`, and `npm run build`. Stop dev server before building. Start with `npm run start` using the verified isolated production-mode configuration; repeat the unpublished checkout denial, confirm new wording and no payment initiation. No production deployment.

## File inventory
- `src/lib/bloom-websites/payments/checkoutPaymentPolicy.ts`
- `src/app/api/websites/storefront/[previewSlug]/checkout/payment/prepare/route.ts`
- `src/lib/bloom-websites/payments/prepareBloomWebsitePayment.ts`
- `tests/checkout-payment-policy.test.mjs`
- `docs/checkout-message-followup-20261216.md`
