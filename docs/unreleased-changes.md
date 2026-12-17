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
| 2026-12-17 | Add read-only admin commerce operations dashboard | 138 available scratch tests passed; local full suite/build and admin browser checks pending |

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
- Add admin-only read-only commerce exception monitoring
- Expand regression and isolated Mongo concurrency coverage
```

If local checkpoints are committed separately, preserve them rather than creating redundant commit messages or rewriting history. This ledger can serve as the release/PR summary.

## Before eventual release
- Verify this patch locally, finish end-to-end Stripe recovery checks, and verify email/POS dispatch against designated development-only recipients and test POS mailbox.
- Verify the admin operations dashboard, establish safe manual reconciliation and recovery-job health monitoring, and review any real findings. The dashboard does not establish provider outcomes or cron availability.
- Review accumulated source diff, indexes and deployment/rollback plan, including legacy unresolved checkout audit. Verify production-mode denials without connecting development to production.
- Regression test GetBloomDirect network, authentication and existing florist flows; run a fresh full build and test suite.
- Obtain explicit deployment approval. Keep publishing and live coupon redemption disabled during the hardening rollout; revisit launch only after operational readiness. Fiserv remains last.
