# BloomWebsites introductory annual offer — Dec. 22, 2026

Apply after the subscription activation hardening patch. No production deployment or activation setting changes are included.

## Pricing and eligibility

- Annual Standard: existing $1,349/year recurring Stripe Price with a server-selected $350 USD one-time coupon; first annual invoice $999 before applicable taxes. Standard renewal remains $1,349/year unless canceled.
- Monthly Standard: $129/month, unchanged.
- Offer for first-time annual subscriptions only; existing or previous paid/entitled subscribers (including former monthly subscribers) are not eligible. An initial unpaid incomplete subscription may retry once Stripe confirms the old checkout and subscription are terminal.
- One website per florist account under the existing unique shop index. Eligibility evidence stays on its billing record through cancellations, retries, and later subscription changes. Do not delete or reset billing history to re-grant the offer. Administratively deleted/recreated accounts must be reviewed.
- New eligible intro checkout sessions may be initiated from Dec. 28, 2026 at 12:00 a.m. ET through Feb. 14, 2027 at 11:59 p.m. ET (exclusive UTC cutoff 2027-02-15T05:00:00Z). Complete an issued checkout within its one-hour session lifetime; a session started just before the deadline may finish just after midnight. New sessions after the cutoff use ordinary pricing. No hidden full-price fallback.
- This offer is independent from storefront/customer coupon redemption and GetBloomDirect Pro. Do not enable either production publishing or live storefront coupon redemption as part of these tests.

## Stripe setup (first in TEST mode)

1. Locate the existing BloomWebsites recurring price configured by BLOOMWEBSITES_STRIPE_ANNUAL_PRICE_ID. It must be $1,349 USD, every year, fixed quantity 1, on the BloomWebsites product. Verify the existing monthly Price is $129 USD monthly. Do not make a new recurring $999 Price.
2. In Stripe's product catalog, create a **coupon**, not a customer-facing promotion code. Name it e.g. BloomWebsites Launch — First Annual Year.
3. Set $350.00 USD fixed amount off, duration **Once**, and restrict to exactly the product that contains the configured annual Price. Do not create a promotion code. No usage cap is required. For development use no redemption deadline.
4. Copy the coupon ID to your local development env file (not the product ID or price ID):
   ```dotenv
   BLOOMWEBSITES_STRIPE_INTRO_ANNUAL_COUPON_ID=<test coupon ID>
   BLOOMWEBSITES_TEST_INTRO_OFFER=true
   ```
   The server-side date override works exclusively with a local development process, a Stripe test key, and the approved connected development DB. It has no effect in production or deployed previews. No coupon ID is sent from the browser.
5. For the actual live release, create a SEPARATE live-mode coupon with matching parameters. Set the live coupon ID via the production environment configuration only when explicitly authorized. Keep the production launch hold closed until release approval. Optionally give the live coupon a provider redemption deadline at Feb. 15, 2027 1:00 a.m. ET (one hour after the backend's strict new-session cutoff). If set, ensure it allows the issued one-hour session to finish. A coupon without a Stripe redemption deadline is still restricted by the backend date window. Do not publicly distribute a code.
6. Verify Stripe's Customer Portal only allows intended BloomWebsites prices; don't expose a promotion code for this offer.

## Automated checks locally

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

Use the actual local development env filename. The opt-in Mongo test uses the isolated scratch database/collections, no Stripe requests.

## Manual Stripe test-mode run (after creating test coupon)

- Confirm test key and isolated dev DB; temporarily set BLOOM_NEW_WEBSITE_ACTIVATIONS=false only in the local dev environment, then restart the dev server. Use a new disposable preview website with no prior subscription history. Set BLOOMWEBSITES_TEST_INTRO_OFFER=true to simulate offer time.
- Select Annual: the dashboard and Stripe Checkout must show $999 before applicable taxes, and $1,349 regular renewal. Verify Stripe's line item is the normal annual Price and discount is -$350, not a discounted recurring Price. Check the completed invoice and subscription's upcoming invoice/renewal. Use Stripe test card 4242 4242 4242 4242. Verify no automatic publication; repeat clicks cannot create a second subscription.
- Cancel an unpaid checkout and retry; confirm same valid quote reuses the session. If switching monthly/annual, the old checkout is closed first. Confirm monthly remains $129, without the offer.
- Cancel a completed annual promotional subscription in test mode; once Stripe confirms terminal status, a new annual activation should show $1,349 even with test override enabled. For incomplete_expired initial unpaid subscriptions without prior entitlement, retry remains eligible while the offer is open.
- Set BLOOMWEBSITES_TEST_INTRO_OFFER=false (today is before the launch window), restart, and confirm a fresh website shows standard annual $1,349. Boundary tests cover the exact production start and end. Simulate a stale page by changing the server price/override then submitting the old quote; the server must request a refresh, not charge a different amount.
- Temporarily configure an invalid test coupon ID for an eligible new website and confirm no payment URL is issued, then restore it. The app validates the exact coupon, price, currency, interval and session subtotal/discount. If Stripe cannot verify the quote it does not expose the link.
- Restore local activation hold and clear the date override after testing. No live cards or real customer money during testing.

## Verification and scope

The patch workspace passed 216 dependency-free tests, including 14 new offer tests. Dependency-based TypeScript/build, opt-in Mongo tests, and actual Stripe test-mode checkout and invoice behavior remain to be verified locally. The public GetBloomDirect launch announcement/pricing and first-florist release controls are separate upcoming patches.
