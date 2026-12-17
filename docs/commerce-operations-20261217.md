# BloomWebsites commerce operations — December 17, 2026

Install over the previous paid-order dispatch patch. No package or environment changes. Nothing is deployed. Live redemption, publishing, Fiserv and payment sandbox restrictions are unchanged.

## What changed

New admin navigation item **Commerce Operations**, at /admin/commerce-operations. The page renders live read-only data from the connected database and refreshes on demand, not automatically. It performs its own admin session check, verifies the current shop role and tracked browser session in MongoDB before making cross-florist queries, and never exposes the report to normal florist accounts. The existing admin navigation and design are retained.

Four views with total counts and oldest-first pages (25 rows):
- **Payment attention:** paid-but-not-finalized and missing-reference checkouts after a two-minute grace, other unresolved payment-processing checkouts after 15 minutes, and legacy unresolved attempts that still have a TTL date. Shows stored Stripe mode, payment ID only if it matches the allowed PaymentIntent pattern, amount, checkout/provider state, reservation state, last reference check, and sanitized error code.
- **Order delivery:** orders with any review-state task or pending/running task aged 15 minutes or more. Shows the task and diagnostic code, never recipient details or claim IDs. An email accepted by the provider is not guaranteed to arrive, and a POS upload is not proof of import.
- **Inventory holds:** active expired reservations or active reservations whose checkout record is missing or belongs to another shop/website. Orphans remain visible even when the recovery job extends their expiry.
- **Coupon holds:** individual expired coupon reservations. Scoped lookup/classification distinguishes missing/mismatched records, unresolved payment, failed or paid checkout still holding capacity, and coupon snapshot mismatch.

Counts reflect stored database records and attention thresholds, not verified processor outcomes. Counts across categories can overlap (e.g., one checkout with both a payment and inventory finding); they are not a total of affected customers. The page indicates when it was checked (Eastern time); rows are sorted by record date, not risk. No customer names, addresses, email, snapshots, payment or POS credentials, recovery keys, raw errors, or coupon codes are rendered. The page can display development test records; payment mode is labeled where recorded, otherwise unknown. Existing older order delivery records with no queue are not inferred to have failed. No issue actions, cron calls, Stripe/Resend/POS calls, automatic releases or resend buttons are introduced. Authentication itself retains normal session behavior.

Queries use allowlisted filters and narrow projections, server-side paging and an eight-second database execution bound per query. Current scope is the early-launch volume; inventory/coupon joins and exact counts should be monitored as volume grows. At most the first 1,000 pages can be browsed. A query or live authorization-check failure renders an unavailable message rather than misleading zero counts. Counts and records may change concurrently as recovery operates; this is an observational snapshot, not a financial ledger.

## Local verification

Stop the dev server, extract the ZIP into the repository root, replace the included files, then:

```powershell
npx --no-install tsc --noEmit

$couponTests = Get-ChildItem .\tests\coupon-*.test.mjs |
    Where-Object { $_.Name -ne "coupon-reservation-mongo-concurrency.test.mjs" } |
    Select-Object -ExpandProperty FullName
node --experimental-strip-types --test $couponTests tests/checkout-payment-policy.test.mjs tests/payment-recovery-policy.test.mjs tests/post-payment-dispatch.test.mjs tests/commerce-operations.test.mjs

npm run test:security
npm run test:fulfillment

$env:BLOOM_RUN_COUPON_MONGO_TESTS = "1"
node --env-file=.env.local --experimental-strip-types --test tests/coupon-reservation-mongo-concurrency.test.mjs
Remove-Item Env:BLOOM_RUN_COUPON_MONGO_TESTS

npm run build
```

Expected: 135 coupon/payment/dispatch/operations tests + 6 security + 3 fulfillment + 7 isolated Mongo = 151 tests. Scratch environment: 138/138 available tests passed. Six existing TypeScript-dependent tax-line tests and seven opt-in Mongo tests require the local dependency/database setup. Mongo test syntax checked, not run here. The new isolated Mongo subtest creates four uniquely named scratch collections in the existing approved test database, exercises actual MongoDB aggregates and scoped joins with synthetic records, checks projections, and verifies reads did not change records. Cleanup drops only its own collections. The actual Next.js build, TypeScript project check and browser render have not been performed here.

## Manual development checks

1. Sign in as admin and open /admin/commerce-operations from the admin sidebar. Review each card, tab, empty state, refresh, mobile horizontal scroll and page navigation where there are enough records.
2. Sign out and visit /admin/commerce-operations directly; must redirect to login. Sign in as an ordinary florist and try the direct URL; must redirect to the florist dashboard, without exposing any cross-shop data.
3. Complete a fresh Stripe sandbox checkout with controlled test addresses. A completed paid order with successful or skipped delivery tasks should not be flagged. A fresh legitimate pending payment should not be flagged during the grace period. Admin data may otherwise correctly show older sandbox exceptions.
4. Review any stored exceptions without modifying existing attempts, releasing holds, or retrying uncertain transfers. Do not fabricate or edit actual paid orders to test the dashboard. The isolated Mongo test covers synthetic non-empty/empty and scoped cases.
5. Confirm previous admin overview and ordinary florist dashboard remain usable, and publishing restrictions remain in place. No production deployment.

## Next
Establish a safe operator procedure for payment and dispatch reconciliation and persistent recovery-job health visibility (last successful run, failures, backlog). Review existing test/legacy exceptions, test failure/recovery end to end, and address operator decisions before release. This patch intentionally does not enable any recovery action.
