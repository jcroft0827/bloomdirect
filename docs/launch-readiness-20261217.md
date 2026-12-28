# BloomWebsites — December 21 release readiness

Target: Monday, December 21, 2026. This is a target, not permission to deploy. First priority is a safe production release of the accumulated hardening changes, without disrupting the existing GetBloomDirect network. Actual first-store commercial publishing is a separate decision and remains default closed pending Joe's explicit approval and the pilot checks below.

## Must finish, in order

### Thursday — release blockers and boundaries
- [ ] Verify first-publish, subscription checkout, resume and domain ownership/routing guards; run the full regression suite. Registration and existing GBD billing remain independent.
- [ ] Review outbound webhook destinations and transport safety on both initial and retry paths. The current code checks DNS before fetch, but fetch can redirect and resolve DNS again; do not claim complete destination safety on the basis of the current tests.
- [ ] Verify authorization and tenant isolation for financial, order, site, domain and admin routes. Do not enable new publishing or coupon redemption as part of this review.

### Friday — test the flows that matter to florists
- [ ] In isolated development, use normal sandbox delivery and pickup checkouts; verify totals, tax, tip, inventory, paid-order records and retry behavior. Test decline/cancel, duplicate events and ambiguous payment recovery; do not use real money.
- [ ] Verify customer and florist emails, fulfillment updates and configured TFPOS dispatch using designated development recipients/mailbox only. Confirm recovery attention records and protected endpoint authentication. Never blindly repeat uncertain charges, emails or POS transfers.
- [ ] Regression test the existing GetBloomDirect registration, sign-in, florist search, send/receive/accept/pay/complete flow (test processor only), and existing Bloom Pro billing/portal access. Check both storefront themes on desktop and mobile for broken paths.

### Saturday — production readiness, no secrets shared
- [ ] Review separate Mongo environments, Stripe live/test isolation and webhook routing/secrets, email/POS configuration, DNS/host routing, and recovery authentication. Check relevant backups/indexes and audit unresolved legacy checkout records before rollout.
- [ ] Verify `BLOOM_NEW_WEBSITE_ACTIVATIONS` is unset or `true` in production (the name is inverse to its behavior; `false` opens first activation). Keep `BLOOM_LIVE_COUPON_REDEMPTION` unset. No production sandbox token or test Stripe keys. Keep `BLOOM_PRELAUNCH_HOLD` unset unless intentionally disabling account registration.
- [ ] Keep the existing once-daily Vercel jobs unchanged for this hardening release. Review hosting plan eligibility and recovery latency separately before a paid-site pilot; monitoring alone cannot guarantee timely recovery.
- [ ] Confirm rollback target, production smoke-test list, and an operator response checklist for paid orders, missing references, stale holds, failed email/POS delivery, and support. Do not modify production data during this review without approval.

### Sunday — freeze the release candidate
- [ ] Review the accumulated diff and `docs/unreleased-changes.md`, complete all unit/contract tests, isolated Mongo tests, TypeScript and clean production build.
- [ ] Exercise production-mode denials in an isolated environment with no production data or credentials. Resolve all launch-blocking failures. Record any accepted limitations. No additional feature work.

### Monday — explicit go/no-go
- [ ] Joe approves the exact deployment scope and commit. Deploy only after approval; preserve new-site and live coupon holds for the hardening release.
- [ ] Smoke test public homepage, existing login/network, preview storefront, held activation UI, admin monitor, and production sandbox/test route denials (404). Check existing production services without placing a real charge or modifying real florist records without explicit approval.
- [ ] Monitor the deployment and scheduled recovery outcomes. If a regression affects existing users, coordinate rollback using the previous known-good deployment; consider data/index changes and any accepted payments before rolling back.

## Additional gates before the first paid florist

These are separate from deploying safe preview-only changes. If Joe chooses a controlled launch, prioritize these over nice-to-have features:
- [ ] Explicit server-side per-website approval/allowlist for subscription and first publication; keep other florists blocked. Revoke permission safely; no dashboard-only enforcement. Test duplicates and concurrent subscription checkout to avoid unintended multiple subscriptions.
- [ ] Verify current entitlement, Stripe live-mode connected merchant, full domain ownership/attachment/publish/pause/resume lifecycle, including conflicting domain mutation/detach requests. The December 18 domain patch serializes application-issued hosting mutations with a durable fence; actual isolated hosting tests and operator review are still required. External changes through the provider console are not serialized.
- [ ] Validate valid live checkout, order/payment records, tax, fulfillment, payout routing and notifications through a specifically approved pilot verification plan. Correct any legacy records through an audited process, not by inventing publication history.
- [ ] Confirm hosting plan eligibility for commercial use and a suitable recovery cadence/response plan before accepting real payments. Do not assume once-daily fallback guarantees same-day order delivery. Establish support availability independently of another person's availability.
- [ ] Launch with a personally approved florist first. Pause onboarding if a payment/order/security issue appears. Do not open self-service publishing to every florist merely because the hardening rollout passes.

## Explicitly deferred
Fiserv integration, gift cards, new themes or broad visual redesigns, new marketing pages, additional integrations, broad self-service publishing, and nice-to-have admin analytics/alerting. Add only a fix needed to unblock launch or protect current customers.

## Verification of the launch safety patch

In local PowerShell, without connecting to production:

```powershell
$allTests = Get-ChildItem .\tests\*.test.mjs |
    Where-Object { $_.Name -ne "coupon-reservation-mongo-concurrency.test.mjs" } |
    Select-Object -ExpandProperty FullName
node --experimental-strip-types --test $allTests
npx --no-install tsc --noEmit
$env:BLOOM_RUN_COUPON_MONGO_TESTS = "1"
node --env-file=.env.local --experimental-strip-types --test tests/coupon-reservation-mongo-concurrency.test.mjs
Remove-Item Env:BLOOM_RUN_COUPON_MONGO_TESTS
npm run build
```

The Mongo test is opt-in, uses a uniquely named scratch database and refuses unsafe configuration; verify `.env.local` is development-only first. The complete suite is larger than the prior targeted suite. Scratch audit: 180 executable tests passed; 6 TypeScript-dependent discount/tax tests require installed dependencies and 9 additional Mongo tests require the user's isolated development connection. Typecheck, build, real DNS/merchant tests and production smoke checks are not verified by the scratch run.

Manually check the Launch dashboard in a regular development florist account. Preview remains usable; new subscription and publication are held; Fiserv is not launch-ready. Existing network registration remains open. If testing domain verification, use a dedicated isolated test hostname, never detach or change a real florist's domain. A normal pause/resume path for a genuinely previously published site requires verified domain, billing and Stripe readiness; the Mongo test validates the compare-and-set behavior without changing real site records.
