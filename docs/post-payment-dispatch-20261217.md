# Paid-order delivery recovery — December 17, 2026

Install over the payment recovery hardening patch. No config or package changes; no launch enablement. The running unreleased-changes ledger is included.

## What changed
The payment finalizer previously set order_committed before calling the two email sends and automatic POS export. A crash before these calls could permanently skip them. It now writes three independent task records onto the permanent order after committed coupon, tax and inventory operations, before the terminal checkout update. Queue creation matches the canonical checkout ID and cannot replace an existing queue. Old unqueued orders are not backfilled or replayed.

The initial finalizer still attempts the deliveries immediately. The protected commerce recovery endpoint also picks up up to five oldest orders with pending tasks per invocation, independent of checkout retention. Each task is claimed atomically before any external delivery. Concurrent workers cannot claim the same task. A running task older than 15 minutes becomes review, never pending. A late confirmation from the exact same claim may resolve that interrupted review. The worker will not dispatch canceled/non-paid orders it observes. A disabled/unconfigured automatic POS integration is skipped. Any previous POS attempt (manual or automatic) prevents another automatic attempt; an uploaded record is required for positive confirmation. An accepted email is recorded as completed only with a saved provider reference; acceptance does not mean inbox delivery. Transport errors, missing confirmation, invalid recipients and interruptions are deliberately held for review. Existing non-placement notification workflows and explicit manual POS resend remain unchanged.

The recovery response adds postPaymentDispatch with checked, claimed, completed, skipped, review, interrupted, and ordersRequiringReview counts. Per-task states and diagnostic codes are stored on BloomWebsiteOrder; no new public endpoint. The new compound order index supports recovery queries. No historical data is automatically changed by the queue.

## Limitations and safe operations
- This is at-most-one **automatic** attempt per task, not a promise of exactly-once external delivery. A crash after claim but before a send cannot be distinguished reliably from a crash after remote acceptance. Never reset a review/running claim or manually resend an uncertain POS transfer until the provider/mailbox/POS import has been checked; the existing manual resend button remains available. A stale worker may still complete later.
- Provider-confirmed placement errors are conservatively held too. A future review UI/workflow will distinguish and safely retry known-not-sent actions. Refund/status/photo email behavior is outside this patch. Initial queue is only created from successful payment finalization, not a migration of old rows. Existing pending legacy checkout finalizations can create a queue.
- A later setting change can affect pending tasks; no guarantee against a concurrent refund/cancellation or configuration change during the external call. The worker checks current eligibility immediately before dispatch, rather than overriding florist settings.
- No external calls made in scratch. Actual Resend acceptance, POS upload/import and recovery endpoint integration require local testing. New index creation and operational backlog must be reviewed before production deployment.

## Local tests
Stop dev server before extracting and building.

```powershell
npx --no-install tsc --noEmit

$couponTests = Get-ChildItem .\tests\coupon-*.test.mjs |
    Where-Object { $_.Name -ne "coupon-reservation-mongo-concurrency.test.mjs" } |
    Select-Object -ExpandProperty FullName
node --experimental-strip-types --test $couponTests tests/checkout-payment-policy.test.mjs tests/payment-recovery-policy.test.mjs tests/post-payment-dispatch.test.mjs

npm run test:security
npm run test:fulfillment

$env:BLOOM_RUN_COUPON_MONGO_TESTS = "1"
node --env-file=.env.local --experimental-strip-types --test tests/coupon-reservation-mongo-concurrency.test.mjs
Remove-Item Env:BLOOM_RUN_COUPON_MONGO_TESTS

npm run build
```

Expected 125 coupon/payment/dispatch tests + 6 security + 3 fulfillment + 6 isolated Mongo = 140. Scratch: 128/128 available tests passed (the existing six tax-lines tests need installed TypeScript; six opt-in Mongo tests need an isolated database). New Mongo subtest uses the actual order schema and shared update builders in a uniquely named disposable collection: verifies only one queue/claim wins, stale review cannot replay, competing claim cannot finish, and an old order stays unqueued. No real commerce record or external send. The test syntax was checked here but actual Mongo, TypeScript and Next build remain local gates.

## Local manual checks
1. Use the isolated development database, Stripe test keys, a test florist and controlled customer/florist email addresses. Do not send test orders to real customers or real shops. Place a new paid order; verify one order, one customer confirmation and one florist notification. In development MongoDB, inspect that specific order's postPaymentDispatch (both emails completed if accepted, with matching nonempty communications.events.resendId).
2. With an unconfigured or disabled automatic POS integration, place an ordinary test order; verify the POS task is skipped with POS_NOT_ENABLED. Emails should still complete.
3. Only if the isolated test POS mailbox/import is available, enable the test integration and place a fresh paid test order. Verify one upload and one POS import, and POS task completed. Otherwise leave this integration check pending.
4. Run the existing protected local commerce recovery endpoint twice, using the existing local CRON_SECRET/INTERNAL_CRON_SECRET without sharing the secret. Confirm no duplicate confirmations or uploads for the completed orders. With missing credentials do not weaken route auth. The real Mongo test covers pending/claim interruption semantics without editing paid orders or intentionally interrupting a live delivery.
5. Confirm canceled/failed checkout never queues an order and regular sandbox/production-mode restrictions remain unchanged. Do not use production credentials or enable launch.
