# BloomWebsites subscription activation hardening — December 22, 2026

Patch against the December 21 project snapshot. Extract at the project root, retaining previous patches and local environment files. Do not deploy or change production activation settings.

## Changes

- A database compare-and-set claims each website's subscription checkout before Stripe Checkout creation. Repeated requests reuse the open session for the same plan; switching plans first closes the old Stripe session. A subsequent click starts the requested plan after confirmed closure.
- The claim is durable and has its own Stripe idempotency key and metadata. Pre-provider failures can release the claim; ambiguous Checkout creation outcomes cannot. A later retry can positively recover a matching session among the customer's 100 most recent Stripe Checkout Sessions.
- Existing subscriptions in incomplete, past_due, unpaid, paused, trialing or active states cannot be replaced through new Checkout. Only Stripe-confirmed canceled or incomplete_expired subscriptions may be replaced.
- BloomWebsites subscription synchronization re-reads Stripe after reading the local snapshot, enforces site/shop/customer and current-subscription or current-attempt binding, and compare-and-sets the local snapshot. A conflicting write retries; a superseded subscription event cannot overwrite the new subscription. Legacy already-linked subscriptions with the expected configured price and customer still synchronize. An untracked pre-patch subscription does not automatically bind.
- Entitlement loss pauses live storefronts; payment recovery does not automatically republish. The return page no longer reports an active subscription based solely on the success URL.
- New billing checkout is permitted only with production live Stripe credentials or local development test Stripe credentials and the approved isolated development DB. The existing activation hold is not changed. GetBloomDirect Pro billing and the separate storefront checkout remain unchanged.

## Local verification

With the development cluster resumed, local Stripe test credentials and local env file only:

```powershell
$tests = Get-ChildItem .\tests\*.test.mjs |
    Where-Object { $_.Name -ne "coupon-reservation-mongo-concurrency.test.mjs" } |
    Select-Object -ExpandProperty FullName
node --experimental-strip-types --test $tests
npx --no-install tsc --noEmit
$env:BLOOM_RUN_COUPON_MONGO_TESTS = "1"
node --env-file=.env.local --experimental-strip-types --test tests/coupon-reservation-mongo-concurrency.test.mjs
Remove-Item Env:BLOOM_RUN_COUPON_MONGO_TESTS
npm run build
```

Use the actual development environment filename if different. The Mongo test only permits the known development cluster or localhost and uses uniquely named scratch collections in BloomCouponConcurrencyTest; it does not send Stripe requests.

Manual verification (local only, disposable preview websites):
1. With the activation hold still closed, verify the new checkout endpoint returns 503.
2. To exercise actual subscription checkout, temporarily set BLOOM_NEW_WEBSITE_ACTIVATIONS=false in the LOCAL environment file and restart the dev server. Verify the Stripe dashboard and keys are test mode, and Mongo is the approved development DB. Do not change production.
3. Open monthly checkout twice in different tabs. Both should lead to the same open Checkout Session, or one request briefly reports preparation and then reuses it. Confirm only one Checkout Session is created.
4. Cancel back to Bloom without paying. Retry monthly and confirm the session is reused. Select annual; expect the previous session to close and a prompt to click Activate again. Confirm the old link cannot be paid, then open annual.
5. Complete a monthly checkout on a fresh site with the Stripe test card 4242 4242 4242 4242 (future expiry, any valid-format CVC). Confirm only one subscription, correct billing period, and no automatic publishing. Verify a repeated activation is refused and Manage Billing is available. Test full cancellation and legitimate new activation on a disposable site.
6. For a declined payment use Stripe test mode and a documented decline test card; verify no entitlement until successful payment. Verify failed renewal/recovery and duplicate/reordered webhook delivery with the Stripe test dashboard or CLI. Ensure old canceled subscription events do not replace the new subscription.
7. Re-close local new activations after testing and restart. Do not publish or deploy.

## Before production release
- Review any pre-patch open Checkout Sessions or unlinked BloomWebsites subscriptions in Stripe and Mongo. Close unpaid old sessions through Stripe or reconcile already paid subscriptions deliberately. Do not clear old claims or link unrelated subscriptions based only on an email or a time threshold.
- If a pending attempt has no session reference, a retry can recover an exact recent session match. If none is found, the operator must verify the outcome in Stripe (API logs, customer sessions, subscriptions, and exact attempt metadata), ensure no creation request could still be in flight, and reconcile the precise attempt before clearing it. Never clear a claim purely because it is old.
- Confirm the configured monthly/annual price IDs, currency, amounts, recurring intervals and portal configuration; do not allow unrelated prices in the portal. Review any historical price IDs before rollout.
- Run the actual TypeScript check, full local build, real Mongo race test and Stripe lifecycle checks. The isolated patch workspace ran 202 dependency-free tests; no live Stripe, Mongo or Next.js build was run here.
- The $999 first-year annual offer is the next separate patch. No pricing changes or marketing announcement are in this patch.
