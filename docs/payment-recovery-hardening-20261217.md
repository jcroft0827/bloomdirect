# BloomWebsites payment recovery hardening — December 17, 2026

Install over the December 16 checkout and coupon-concurrency patches. Local development only. Leave BLOOM_LIVE_COUPON_REDEMPTION unset; new-site publishing restrictions and Fiserv are unchanged. There are no new package dependencies.

## Scope
- Preserve inventory, coupon capacity and durable checkout snapshots if Stripe creation may have succeeded for **any** checkout, including orders without a coupon. If a pre-provider failure is proven, close the exact attempt before releasing holds, enabling retry of interrupted cleanup. Missing/ineligible evidence never authorizes a release.
- Keep unresolved checkout records out of the existing TTL index by setting expiresAt to null as soon as inventory is reserved and when payment is claimed. A safe pre-provider close or processor-confirmed terminal cleanup or committed order restores the seven-day retention date. No index changes are required. Existing recoverable legacy records are protected at the beginning of commerce recovery. Previously TTL-deleted records cannot be reconstructed from this change; orphan inventory is held for manual review, never automatically released. The legacy pre-release production audit/backfill must be explicitly approved and performed before relying on the new behavior.
- Freeze Stripe account, mode and a server-generated recovery identity in the winning payment claim. Include the recovery identity in Stripe metadata. Cron performs a read-only search after a two-minute grace period in the original account; checks every five minutes at most per attempt (up to ten searches per pass). Retrieve the positive match again, require exact attempt/site/shop/recovery-key/mode/account/amount/USD, and atomically fill an empty reference. Search is eventually consistent; zero, multiple, mismatching, failed or unavailable search results remain held for review. No recovery code creates a new PaymentIntent. Legacy missing-reference rows without the new identity need manual review.
- Original preparation cannot overwrite a recovered different reference. Subsequent retrieval/cancellation/finalization checks the frozen merchant connection, expected Stripe mode/ID/currency/amount, and actual received amount for a succeeded intent. Unknown Stripe statuses are treated conservatively. Existing known-reference recovery still works without requiring shop launch readiness.
- Signed webhook handling retries unexpected failures (including coupon cleanup and unexpected DB/network errors) instead of acknowledging them as completed. This patch does not bind missing IDs directly from webhook payloads; the separate read-only recovery query does that.
- Recovery output includes missing-reference checked/recovered counts and held-for-review inventory counts. Removed an unused inventory-expiry utility that released stock without checking payment state.
- An ambiguous attempt with no positive provider evidence remains held indefinitely pending reconciliation; do not manually delete holds.

References: https://docs.stripe.com/api/payment_intents/search (eventual consistency); https://www.mongodb.com/docs/manual/core/index-ttl/ (non-date TTL values do not expire).

## Automated local verification
Stop dev server, extract the ZIP into the project root and overwrite the included files.

```powershell
npx --no-install tsc --noEmit

$couponTests = Get-ChildItem .\tests\coupon-*.test.mjs |
    Where-Object { $_.Name -ne "coupon-reservation-mongo-concurrency.test.mjs" } |
    Select-Object -ExpandProperty FullName
node --experimental-strip-types --test $couponTests tests/checkout-payment-policy.test.mjs tests/payment-recovery-policy.test.mjs

npm run test:security
npm run test:fulfillment

$env:BLOOM_RUN_COUPON_MONGO_TESTS = "1"
node --env-file=.env.local --experimental-strip-types --test tests/coupon-reservation-mongo-concurrency.test.mjs
Remove-Item Env:BLOOM_RUN_COUPON_MONGO_TESTS

npm run build
```

Expected: 114 coupon/payment/recovery tests (103 existing + 11), 6 security and 3 fulfillment = 123; real Mongo suite = 5 (parent + four subtests), total 128. Mongo scratch collections explicitly opt in and use the approved dev cluster only; new subtest tests actual model atomic reference attachment and TTL protection, not a live Stripe query. In the scratch environment 117/117 available tests passed; six existing discount-tax-line tests require TypeScript dependency unavailable here. Mongo test syntax was checked, not run against a real DB. Full Next build and tsc remain local tasks.

## Next sandbox verification
- Prepare and pay a new ordinary order and a new coupon order in development Stripe test mode. Confirm one order, accurate processor amount, exactly one redemption and correct inventory state.
- Decline and retry a new test coupon order; confirm reservation release only after terminal cancellation.
- Prepare a test order without completing payment, then cancel that exact test intent using Stripe test Dashboard and run the existing protected commerce recovery route locally. Verify no paid order, inventory/coupon release and no duplicate cleanup on rerun. Do not cancel any live payment.
- Test missing reference recovery with a controlled isolated test fixture or separate read-only Stripe lookup; actual Stripe search/cron end-to-end not yet verified here. Do not clear actual attempt IDs or change live data to simulate faults.
- Separately audit notification/POS delivery after an order is committed, retry/fairness and operations visibility; historical unresolved attempts without reliable evidence require manual review. No production deployment/feature activation until these are completed and explicitly approved.
