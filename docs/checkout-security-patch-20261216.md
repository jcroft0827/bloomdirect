# BloomWebsites — Checkout security patch (2026-12-16)

Base: December 15 uploaded source archive. Development only; do not deploy yet.

## Install
1. Stop npm run dev. Confirm git status --short is clean. Back up local changes if any.
2. Extract ZIP into the project root, preserving src/ and tests/ paths. Replace matching files. No dependencies or environment-file changes required.
3. Run git status --short, git diff --stat, then npx --no-install tsc --noEmit.
4. Run the following PowerShell-compatible command (one line):

```powershell
node --experimental-strip-types --test tests/checkout-payment-policy.test.mjs tests/coupon-sandbox-gate.test.mjs tests/coupon-owner-gate-regression.test.mjs tests/coupon-owner-ui-sandbox-contract.test.mjs tests/coupon-preparation-contract.test.mjs tests/coupon-provider-ambiguity-contract.test.mjs tests/coupon-prepare-reservation-contract.test.mjs tests/security-network-destination.test.mjs tests/production-config.test.mjs tests/fulfillment-status.test.mjs
```

5. Verify locally with npm run dev and the existing isolated development database and Stripe test account. Do not use live keys or real cards. Sign in as the owner of a test website; no admin role is required. Verify preview, normal test payment, discounted test payment, order status and exact totals. Verify a second regular florist can test their own site but not another owner's preview. Verify paused sites cannot prepare payments. Do not switch the database to production to test a denial. Unit tests cover the wrong-key, wrong-database and production cases without touching live infrastructure.
6. Run npm run build after local checks. Production-like runtime checks must use an isolated configuration and must not place a real order. Confirm the test capability and coupon-preview endpoints return 404 outside development, the coupon test UI is absent, and no unpublished website can initiate payment. Existing live custom-domain checkout must be regression-tested in a controlled environment before deployment. Do not deploy without explicit approval.

## Changes
- Shared server policy denies sandbox outside development, including Vercel preview/production, and requires Stripe test keys and the already-approved connected development database. Owner role is not restricted to admin; private scripted token path also requires the approved database.
- Payment preparation requires either authorized isolated sandbox or a live, verified custom-domain storefront with matching host and a live Stripe key in production. Paused sites and Fiserv are blocked from new payment preparation. The service rechecks mode/status/key/database before even retrieving an existing payment intent. No changes to confirmation, webhook, reconciliation, fulfillment, refund or publishing routes.
- Production coupon testing endpoints return 404; the storefront promo form and development diagnostics are hidden in production until coupon redemption is completed. Florist coupon management is preserved with neutral production messaging.
- New executable policy tests and updated outdated coupon source-contract assertions; existing financial/reservation assertions retained.

## Checks performed
Targeted suite: 38/38 passed under Node 22.16.0 in the audit container. Broader suite: 109/113 passed; one Mongo-dependent test file failed because mongoose was unavailable, and three unchanged registration/publishing source assertions failed. Full Next.js build, TypeScript project check, browser and real Stripe/MongoDB tests were not run here because the archive does not include installed dependencies or service configuration. Run these locally. No production changes made. The stricter host/live-key requirements and temporarily hidden promo field are intentional; validate them before any release.

## File inventory
- `src/app/api/websites/storefront/[previewSlug]/checkout/coupon-preview/route.ts`
- `src/app/api/websites/storefront/[previewSlug]/checkout/coupon-test-status/route.ts`
- `src/app/api/websites/storefront/[previewSlug]/checkout/payment/prepare/route.ts`
- `src/components/websites/CouponsManager.tsx`
- `src/components/websites/storefront/BloomWebsitePaymentCheckout.tsx`
- `src/lib/bloom-websites/coupons/authorizeCouponSandboxPreparation.ts`
- `src/lib/bloom-websites/payments/checkoutPaymentPolicy.ts`
- `src/lib/bloom-websites/payments/prepareBloomWebsitePayment.ts`
- `tests/checkout-payment-policy.test.mjs`
- `tests/coupon-owner-gate-regression.test.mjs`
- `tests/coupon-owner-ui-sandbox-contract.test.mjs`
- `tests/coupon-preparation-contract.test.mjs`
- `tests/coupon-prepare-reservation-contract.test.mjs`
- `tests/coupon-provider-ambiguity-contract.test.mjs`
- `tests/coupon-sandbox-gate.test.mjs`
