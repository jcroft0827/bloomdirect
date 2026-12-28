# Public BloomWebsites launch announcement — December 28, 2026

Scope: public-facing marketing text and pricing; no changes to Stripe checkout,
billing eligibility, the publishing gate, storefront coupon redemption, or
processor availability. No production deployment is performed by this patch.

- The homepage hero and pricing card emphasize the $999 first year, $350 off,
  $1,349 annual renewal, and unchanged $129 monthly alternative.
- Campaign copy follows the existing server-side offer window (December 28
  through February 14 inclusive, Eastern time); the exact deadline is derived
  from the billing policy. No public promo code or sandbox override is used.
- While the production activation hold is on, the announcement explicitly
  states that new paid subscriptions and first-time publishing are paused.
  Once Joe authorizes release and changes that hold, fresh public pages show
  that activations are open without another marketing code change.
- The homepage FAQ and its structured data use the same rendered answers; the
  structured base-plan prices remain the standard prices, not a universal
  introductory price. Website-builder and cost-guide pages share campaign
  pricing. Other public landing pages and guides use the same status text.
- Render affected marketing routes dynamically to avoid a build-time or
  stale revalidation price after the promotion expires. No new images.
- The annual subscription offer is independent from storefront customer
  coupons. Do not enable storefront coupons or Fiserv here.

## Verify locally

Run these from the repository root, using the actual local development
configuration and no production database or live Stripe credentials.

```powershell
node --experimental-strip-types --test tests/public-launch-marketing.test.mjs tests/subscription-intro-offer.test.mjs
npx --no-install tsc --noEmit
npm run build
```

During the campaign window:
1. Set BLOOM_NEW_WEBSITE_ACTIVATIONS=true in local .env.local; restart the dev
   server. Visit the home page on desktop and mobile: show $999 first year,
   $350 savings, $1,349 renewal and $129 monthly, the deadline, and the
   publishing hold. The Build Free button should still lead to registration.
2. In the isolated development environment only, temporarily set
   BLOOM_NEW_WEBSITE_ACTIVATIONS=false and restart; verify that the marketing
   pages now say new subscriptions/publishing are open. No real transactions.
3. Check /florist-websites, /florist-ecommerce, /switch-florist-website,
   /blog/florist-website-seo, and /blog/how-much-does-a-florist-website-cost.
4. Confirm the FAQ and pricing are consistent. Confirm any new-user dashboard
   offer remains unchanged. Restore the local hold to true.
5. The automated tests cover offer start/end and the no-promotion state
   outside the window. The test override cannot extend public marketing.

Keep production BLOOM_NEW_WEBSITE_ACTIVATIONS=true until the final explicit
release decision. This patch does not resolve the remaining production tax,
hosting, outbound connection security, or password-reset delivery review.

## Additional release gate: password recovery

A known existing production test account reportedly did not receive a reset
link. This is unverified as a delivery failure; do not assume it is fixed.
The reset request deliberately uses a generic success response for missing
accounts and rate-limited requests, and successful API acceptance does not
prove inbox delivery. For this account:

1. Check the logged-in account's Communications / Email History for the reset
   event and Resend ID, and the corresponding send event in Resend's Emails
   dashboard. Check the registered email spelling and inbox/junk filters.
2. If the send is present, investigate its delivery, bounce, delay or
   suppression status. If absent, check Vercel runtime logs for the
   /api/auth/forgot-password request and its status. Never share API keys,
   reset URLs/tokens, passwords or message bodies.
3. Verify a reset email on a disposable account, confirm the canonical
   GetBloomDirect hostname and valid expiration, reset the password, verify
   the new password logs in, and verify old sessions and reused/expired
   tokens fail. Do not run repeated resets on actual florist accounts.
4. This marketing patch does not change authentication. Keep the issue open
   until the cause and the actual end-to-end reset behavior are verified.
