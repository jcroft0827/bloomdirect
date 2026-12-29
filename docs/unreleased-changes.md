# BloomWebsites — unreleased changes and commit log

Started December 17, 2026. This is the running release ledger for the current local development series. Append to it whenever another patch is installed and verified; do not treat a passing test as permission to deploy. Keep production stable for existing GetBloomDirect florists. No new website publishing, live coupon redemption, or Fiserv enablement without Joe's explicit approval. Sandbox is development-only.

| Date | Local checkpoint / suggested commit subject | Verification |
|---|---|---|
| 2026-12-16 | Harden storefront checkout and isolate payment sandbox | Local targeted tests, build and manual checks reported passed |
| 2026-12-16 | Clarify unpublished storefront payment restriction | Local checks reported passed |
| 2026-12-16 | Prepare gated coupon redemption and validate checkout totals | 101 tests reported passed |
| 2026-12-16 | Make coupon reservation and payment claims concurrency-safe | 116 tests including isolated Mongo reported passed; manual tests reported fine |
| 2026-12-17 | Preserve unresolved payments and recover missing Stripe references | 128 tests reported passed; actual lost-reference Stripe scenario not independently verified |
| 2026-12-17 | Persist and recover paid-order notification and POS dispatch | 128 available scratch tests passed; Joe reported the previous checkpoint went well (individual 140-test output not supplied) |
| 2026-12-17 | Add read-only admin commerce operations dashboard | 138 available scratch tests passed; Joe reported all set after local verification (individual 151-test output not supplied) |
| 2026-12-17 | Monitor scheduled commerce recovery and webhook retry runs | 153 available scratch tests passed; Joe reported everything passed at the local checkpoint |

| 2026-12-17 | Harden first-publish/resume and bind launch to current domain evidence | 180 available scratch tests passed; Joe reported all 195 local tests and TypeScript checks passed |

| 2026-12-18 | Serialize hosting domain mutations and verify provider outcomes | 192 available scratch tests passed; full local suite, isolated Mongo tests, build and isolated real-domain verification pending |

## Consolidated release notes

### Checkout security and usability
- Permit test checkout only in the isolated development database using Stripe test mode and authorized site ownership or existing private test gate; no admin role required.
- Fail closed on deployed previews; constrain production checkout to live sites, verified matching host and live processor credentials.
- Remove sandbox and coupon test endpoints/UI from production. Explain unavailable payments with “Payments are only available for live websites.” Retain generic wording for other live-site failures.

### Coupons and payment consistency
- Add server-controlled, default-off live coupon redemption flag. Keep it unset.
- Accurately allocate merchandise discounts, recompute tax, freeze authoritative coupon/tip/fee/total snapshots, and preserve totals across retries.
- Reject charges below the supported minimum before taking holds or creating a payment; never artificially charge a zero-dollar basket.
- Protect capacity, active holds, coupon terms, edit/delete races and usage counts with atomic scoped writes; allow pause without invalidating existing claims.
- Claim payment preparation once, preventing competing requests from mixing totals and snapshots. Commit redemption idempotently with the paid order.

### Payment resilience
- Preserve inventory and coupon holds when a processor response is ambiguous, even without a coupon; release only after safe closure or verified terminal outcome.
- Protect unresolved checkout records from TTL deletion. Retain orphan or ambiguous cases for review.
- Freeze Stripe account, mode and recovery identity. Recover only a unique, independently verified missing PaymentIntent reference in the recorded account; never create another intent during recovery.
- Verify processor identity, currency and exact amount received; retry unexpected webhook failures. Report missing-reference recovery and inventory held for review.

### Post-payment delivery
- Persist independent customer confirmation, florist new-order email and automatic TFPOS export tasks after financial and inventory commits and before the terminal checkout update.
- Recover pending tasks via the existing protected commerce recovery job, independent of checkout TTL; do not replay historical orders.
- Atomically claim each delivery. Retain uncertain sends for review instead of duplicating an email or upload; require a persisted Resend reference to mark email accepted.
- Skip automatic POS export if disabled/unconfigured, and avoid automatic duplicates if a prior manual/automatic attempt exists. Require upload evidence before marking completed.
- Report new dispatch results, stale claims and total orders requiring review in the cron response. Operator-facing read-only review is added below; safe manual reconciliation remains future work.

### Commerce operations
- Add a read-only, administrator-only Commerce Operations page in the existing admin navigation, with a fresh role and tracked-session check.
- Show payment attention, aged or review-state delivery tasks, expired/orphaned inventory reservations, and expired coupon holds, with bounded, paginated lists and full category counts.
- Use explicit projections and safe references; omit customer details, credentials, recovery keys and provider error messages. Report load/auth-check failures without pretending zero issues.
- Keep all recovery/financial actions and external provider calls out of the report. No automated or manual resend, payment mutation, inventory release, or publishing action is added.

### Recovery-job monitoring
- Persist independent start/finish records and allowlisted aggregate results for both existing protected recovery endpoints; use a 30-day telemetry-only TTL and compare-and-set completion.
- Distinguish clean completion, completed-with-attention, failed, running, missing finish, overdue, not observed, and unavailable monitoring data. Record webhook retry selections, claims, outcomes and remaining due backlog separately.
- Surface schedule, latest run, last completed execution and last clean completion, counters and recent history on the administrator-only Commerce Operations page. Manual requests are observations, not proof of scheduler health.
- Leave existing cron schedules, authentication, batch/retry limits, financial side effects and publishing blocks unchanged. Monitoring failures must not replace the actual recovery result.

### Launch safety and regression coverage
- Keep public registration and existing GetBloomDirect billing separate from the default-closed first-publish and new BloomWebsites subscription gate.
- Require real publication history to resume a paused website; hide resume for records without it. Require explicitly selected Stripe for publication readiness; Fiserv remains deferred.
- Scope DNS verification and routing observations to the current domain and verification token. Require unchanged website lifecycle, domain evidence, Stripe selection and subscription access at the final publish/resume write.
- Refresh outdated registration/activation tests and add launch safety policy and isolated Mongo compare-and-set coverage. Domain detach/attach races addressed by the next checkpoint below; commercial launch testing and approval remain pending.

### Domain operation safety
- Acquire a durable, tenant-scoped operation fence before changing/removing or attaching a hostname. Keep the previous hostname reserved in the unique index until detachment has been confirmed; if the new hostname becomes unavailable, preserve the old hostname without falsely restoring routing readiness.
- Require current domain revision and absence of a pending operation for DNS, routing and launch writes. Use scoped atomic updates instead of stale document saves. Block first publication/resume while hosting changes are pending.
- Distinguish known provider rejection and read-only failure from an uncertain mutation. Verify the project before interpreting a domain 404; never infer detachment from provider outages. Retain the operation fence for uncertain outcomes and do not auto-expire it.
- Add provider mocks and real-Mongo race tests. See `docs/domain-operation-safety-20261218.md` for manual review and isolated tests. No global activation or live coupon flags were opened.

## Draft deployment commit message (do not push yet)

Suggested subject if these changes remain a single uncommitted batch:

```
Harden BloomWebsites checkout, coupons, payment and order recovery
```

Suggested body:

```
- Isolate Stripe sandbox to development and enforce live checkout eligibility
- Clarify payment restrictions for unpublished websites
- Gate live coupon redemption and freeze authoritative checkout totals
- Harden coupon capacity, term edits and concurrent payment preparation
- Preserve ambiguous payment holds and reconcile verified missing Stripe references
- Retry unexpected webhook failures and prevent unresolved checkout TTL loss
- Persist independent paid-order email and POS delivery tasks with safe recovery
- Add admin-only read-only commerce exception and recovery-job monitoring
- Harden new-site publication, resume, and domain verification gates
- Serialize hosting domain changes and preserve uncertain operations for review
- Expand regression and isolated Mongo concurrency coverage
```

If local checkpoints are committed separately, preserve them rather than creating redundant commit messages or rewriting history. This ledger can serve as the release/PR summary.

## Before eventual release
- Verify the launch safety patch locally, finish end-to-end Stripe recovery checks, and verify email/POS dispatch against designated development-only recipients and test POS mailbox.
- Verify the admin operations dashboard, establish a safe operator reconciliation checklist, and review any real findings. Defer expanded proactive alerting until after the hardening release unless the pilot needs it. Verify observed runs on the eventual deployed scheduler; the dashboard does not establish provider outcomes or scheduler delivery. Review the daily recovery cadence versus the existing frequent-schedule example before onboarding live florists.
- Review accumulated source diff, indexes and deployment/rollback plan, including legacy unresolved checkout audit. Verify production-mode denials without connecting development to production.
- Regression test GetBloomDirect network, authentication and existing florist flows; run a fresh full build and test suite.
- Obtain explicit deployment approval. Keep publishing and live coupon redemption disabled during the hardening rollout; revisit launch only after operational readiness. Fiserv remains last.

See `docs/launch-readiness-20261217.md` for the condensed December 21 target and explicit release gates.

## 2026-12-22 — Subscription activation safety
- Serialize BloomWebsites subscription checkout with a durable scoped claim and Stripe idempotency; reuse same-plan sessions, require confirmed closure before a replacement, and retain ambiguous outcomes for verification.
- Refetch authoritative subscriptions for lifecycle events and protect billing updates with snapshot compare-and-set and exact subscription/activation ownership. Preserve billing pause and no automatic republish.
- Keep activation closed by default and local subscription tests isolated from production; avoid false success messaging.
- Add dependency-free regression coverage and an opt-in MongoDB checkout/sync race test. Local TypeScript, full build, Mongo race and Stripe lifecycle checks remain outstanding. Introductory annual offer follows separately.

## 2026-12-22 — Introductory first-year annual offer
- Introduce server-calculated $999 first annual invoice for eligible first-time BloomWebsites annual subscribers Dec. 28–Feb. 14 Eastern, preserving the $1,349/year recurring Price and $129 monthly.
- Use an exactly validated, product-restricted Stripe $350 USD once-only coupon; preserve one-time eligibility history, and require explicit acknowledgement of first and renewal prices. Refuse mismatched, unavailable, or stale quotes instead of silently charging full price.
- Use a one-hour intro checkout lifetime; test-date override requires test Stripe credentials and the connected isolated development DB.
- Display first-year and renewal pricing in dashboard checkout. Add boundary, eligibility, price/coupon validation and stale quote tests; extend isolated Mongo race coverage.
- Create and verify separate test/live Stripe coupons before release. Public homepage announcements and pricing are still pending; production hold unchanged.

## 2026-12-28 — Public launch announcement and introductory annual pricing
- Advertise the first-year promotional price with regular renewal, terms and
  monthly alternative. Derive the offer window and the price from the same
  billing policy; remove public promotion copy after expiration.
- Use the existing default-closed activation hold to reflect actual launch
  status on public landing pages and guides; keep checkout and publication
  controls unchanged. Preserve standard pricing in structured price data
  and use the same FAQ content for rendering and structured FAQ data.
- Local typecheck, build and desktop/mobile visual review remain pending;
  see docs/public-launch-marketing-20261228.md.

## 2026-12-29 — Final outbound connection security checkpoint

- Resolve and pin every initial/retry webhook, POS connection test and export
  to a validated address; reject unsafe and mixed DNS answers, bound DNS and
  HTTP request time, and prohibit webhook redirects. Preserve original HTTPS
  and FTPS certificate identity, signed payloads, and retry bookkeeping.
- Keep existing FTP, FTPS and SFTP protocols; explicitly require FTP passive
  transfers to stay with the control peer. Supplied local HTTP/private-host
  testing is limited to explicit local development, never deployed previews.
- Extend the security script and add transport mocks and a local HTTP redirect
  regression. Scratch checks: 24 security and 239 dependency-free tests
  passed. Full local build/typecheck and designated POS mailbox test pending.
- No payment, activation, marketing or production configuration changes.
  Retain the launch hold and storefront coupon flag until release approval.
  Password recovery monitoring, commercial hosting eligibility, scheduled
  job evidence and first-florist verification remain on the release checklist.

See `docs/outbound-connection-security-20261229.md` for compatibility notes,
test steps and remaining transport limitations.
