# BloomWebsites coupon release preparation — December 16, 2026

## Scope and installation
This is an incremental local-development patch on top of the December 16 checkout-security and checkout-message patches. Extract the archive into the repository root (overwriting the included files). No configuration, package dependencies, subscription, publishing, domain-verification, Fiserv integration, webhook, or recovery changes are included.

**Do not deploy or enable live coupon redemption yet.** The new server-only `BLOOM_LIVE_COUPON_REDEMPTION` flag defaults off. It only permits the live path in a production Stripe-live checkout that already meets the live storefront authorization rules. It does not authorize publishing. Leave it unset in all environments until the remaining checks and fixes are completed and release is explicitly approved. There is no need to add this setting to .env.local. Development sandbox authorization remains owner-scoped, Stripe-test-only and bound to the approved development database. The sandbox endpoint remains development-only.

## Changes
- Shared coupon redemption policy for the preview and payment preparation endpoints and the deep payment service; live promo-code UI is available only through the live page's server-controlled flag.
- Frozen server-authoritative discount and totals displayed for prepared payments, including retry responses; coupon and tip must match a previously prepared attempt.
- Reject final USD checkout totals below 50 cents before acquiring new inventory/coupon holds or initiating Stripe payment. Zero-dollar checkouts are not supported by the existing payment/order flow; no artificial charge is added. A merchandise discount of 100% is allowed if remaining charges meet the payment minimum.
- Atomic deletion filter prevents removal of coupons with pending reservations or recorded redemptions.
- Coupon management status reflects the live release flag and eligible website status (not a guarantee of merchant readiness).

## Local verification
Use the existing isolated development database and Stripe test-mode configuration. Do not connect a production DB or use a real credit card.

In PowerShell at the project root:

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

Expected coupon/policy test count: 92 (previous 84 plus 8 new). Scratch verification: 86 coupon/policy tests and 9 security/fulfillment tests passed. The existing six-test discount-tax-lines suite requires the project's installed TypeScript package, unavailable in the scratch environment, so it was not rerun successfully here. Full Next build, TypeScript type check, real MongoDB concurrency and Stripe sandbox integration remain local verification tasks.

Manual checks in development:
1. Normal checkout without a coupon; verify payment total and paid order.
2. Active percentage and fixed-amount coupons; apply each to a fresh checkout, compare discount, merchandise, tax, fees, tip and total before and after payment preparation; confirm the paid order and redemption count.
3. A 100% coupon on a pickup order with no remaining fees/tip and a zero total: confirm clear rejection, no payment created and no new inventory or coupon reservation.
4. A 100% merchandise coupon where fees or tip leave at least $0.50: verify checkout is eligible for payment of the real remaining total.
5. Invalid/expired/paused coupon rejects; removing it allows regular checkout.
6. In a production-mode local build with test credentials, the coupon-test-status and coupon-preview routes remain unavailable (404) with the flag unset. No sandbox or promo-code control is shown. Keep new-site go-live controls blocked.

## Remaining before any live coupon release
- Coupon terms can change between evaluation and reservation; protect term changes and usage limits under in-flight reservations, and bind reservation to the evaluated terms.
- Harden concurrent same-attempt payment preparation so tax/tip/checkout snapshot cannot be overwritten by a competing request.
- Run the existing opt-in MongoDB concurrency test against an isolated disposable test database and extend cases for the above races, retries, cancellation, ambiguous provider outcomes, webhook and recovery finalization.
- Verify paid amount, coupon usage, order, notifications and POS export end to end. Then obtain explicit release approval; do not assume this patch authorizes a deployment.
