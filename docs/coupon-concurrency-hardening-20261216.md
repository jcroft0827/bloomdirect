# BloomWebsites coupon concurrency hardening — December 16, 2026

Install on top of the checkout-security, checkout-message and coupon-release-preparation patches. This is development-only verification; do not deploy or enable BLOOM_LIVE_COUPON_REDEMPTION. No package changes, new website publishing, sandbox access changes, Fiserv work, production configuration, or data migration.

## Changes

- Coupon reservation rechecks the exact server-evaluated code, discount type/amount, minimum, dates, usage limit and active state in its single-document atomic capacity update. Expiry is checked at evaluation and again in Mongo. A pending hold counts against capacity even after expiry until verified reconciliation.
- New holds record a terms hash for same-attempt retries. Existing legacy holds remain recoverable and the existing redemption ledger/commit/release semantics are preserved.
- Discount, minimum, dates and usage-limit changes are blocked while a payment reservation is pending; previously used coupons also retain their original code/type/amount. The edit guard uses an atomic predicate, not a stale read followed by save. Pause/reactivate changes only the status field, never stale financial values. Existing in-flight orders retain the frozen terms. The dashboard shows pending reservations and disallows their deletion.
- Native tax calculation no longer persists independently. The winning checkout attempt claim writes its entire financial snapshot (cart/order, tax, tip, coupon and Stripe amount) and changes status to payment_processing in one update, conditional on validated status and an active inventory reservation. Losing requests cannot write alternate tax/order snapshots or acquire coupon holds.
- A last-slot failure clears the stale discount in the browser and requires the customer to review before they initiate any new checkout. No automatic higher-price payment.

## Step 1: local regression and build

Stop the dev server and extract into the repository root; overwrite the included files. Use the approved development database and Stripe test credentials.

```powershell
npx --no-install tsc --noEmit
$couponTests = Get-ChildItem .\tests\coupon-*.test.mjs |
    Where-Object { $_.Name -ne "coupon-reservation-mongo-concurrency.test.mjs" } |
    Select-Object -ExpandProperty FullName
node --experimental-strip-types --test $couponTests tests/checkout-payment-policy.test.mjs
npm run test:security
npm run test:fulfillment
npm run build
```

Expected: 103 coupon/policy tests (92 previous + 11 new), plus 6 security and 3 fulfillment tests = 112 total. Scratch executed 106/106 available tests; six existing tax-line tests require installed TypeScript, unavailable here. Full local type-check and build are required. The Mongo test has been syntax-checked but not executed here.

## Step 2: isolated real Mongo concurrency test

This test uses the real application Mongoose schemas and shared query builders in unique scratch collections inside BloomCouponConcurrencyTest, never in the normal development or production database. It makes no Stripe calls. It only accepts the known development Atlas hostname or localhost and only runs after explicit opt-in. It drops its own scratch collections on completion, not the database. The Atlas development database user needs create/write/drop permissions for its temporary database. If permissions are denied, stop and report the error; do not broaden production privileges.

Assuming your existing development configuration is in .env.local:

```powershell
$env:BLOOM_RUN_COUPON_MONGO_TESTS = "1"
node --env-file=.env.local --experimental-strip-types --test tests/coupon-reservation-mongo-concurrency.test.mjs
Remove-Item Env:BLOOM_RUN_COUPON_MONGO_TESTS
```

If your existing local development configuration is in .env, substitute that filename. No need to share credentials or change your connection string. If you have already set COUPON_TEST_MONGODB_URI, it takes precedence; ensure it is development-only or remove that override. Expect one parent test and three subtests (4 total, no skipped tests). The database may require permission to create the scratch collections. No production DB should be used.

## Next: sandbox integration and recovery verification

1. Create a fresh development coupon with a usage limit of 1, open two independent browser sessions authenticated to the test florist, and apply it to two distinct checkout attempts. When one holds capacity, the other must not get a second discounted payment. Confirm status and recovery of holds.
2. With the first payment prepared but not completed, refresh the coupon manager in another tab; confirm the pending count. Attempt to edit protected financial terms or delete; must reject/disable. Pause the coupon; existing prepared checkout may still complete and increment the count once. A new attempt must not use the paused coupon.
3. Complete Stripe test payment and ensure exactly one paid order, correct coupon and tax/tip amounts, and exactly one redemption. Verify no-coupon checkout as well.
4. Verify cancellation and failed/ambiguous provider outcomes, recovery, notifications and POS export before any live redemption or publishing approval.

This patch does not claim that a live Mongo race test or real checkout passed without running those tests. The real-Mongo test exercises the shared predicates and models, not the full browser/Stripe request path. Live release remains blocked pending complete verification. Existing ambiguous payment recovery (including attempts with missing provider IDs and long-lived holds) is still a separate review item.
