# Domain operation safety — December 18, 2026

Scope: Friday checklist #1. No activation, billing, sandbox, coupon, cron or hosting plan changes. No live deployment authorized.

## Behavior

- Domain replacement/removal claims a tenant-scoped Mongo write before any hosting mutation. The current hostname remains reserved until hosting confirms removal. Publication/resume requires an unlocked record and the exact domain revision used for the verification observation.
- Domain attachment uses the same fence, and domain verification and routing-status observations cannot write into a changed or pending record. A new revision persists after release, including when the hostname and ownership token stay identical.
- New-domain conflicts are still guarded by the existing unique partial `customDomain` index. A late conflict after detachment keeps the original domain saved, marks routing not ready, and requires reconnecting hosting. It never restores obsolete provider readiness.
- Provider HTTP/request errors no longer imply absence. A project-domain 404 requires a successful matching project lookup. Known pre-mutation/read failures and explicit rejections can clear the claim without restoring readiness. An uncertain provider operation, failed confirmation, failed DB completion or interrupted worker keeps the claim locked. No time-based takeover.
- A legacy live website missing its ownership token is not reset by a read request; support must review it. Older documents without the new operation fields continue to match the initial unlocked state.

## Verification

Scratch: 192 passing available tests (including 12 new domain-operation tests using mock Vercel responses). The full normal suite is expected to have 198 tests with installed dependencies; the opt-in Mongo file is expected to have 10 tests (parent + 9 subtests), for 208 total. The 6 discount-tax tests requiring installed dependencies, real Mongo test, TypeScript and build are not independently run here. No DNS or real Vercel mutation was performed.

```powershell
$allTests = Get-ChildItem .\tests\*.test.mjs |
    Where-Object { $_.Name -ne "coupon-reservation-mongo-concurrency.test.mjs" } |
    Select-Object -ExpandProperty FullName
node --experimental-strip-types --test $allTests
npx --no-install tsc --noEmit
$env:BLOOM_RUN_COUPON_MONGO_TESTS = "1"
node --env-file=.env.local --experimental-strip-types --test tests/coupon-reservation-mongo-concurrency.test.mjs
Remove-Item Env:BLOOM_RUN_COUPON_MONGO_TESTS
```

Check development Domain and Launch pages. Without touching a real customer's domain: save an unused disposable test hostname, verify only using its own TXT challenge, connect routing only against a designated isolated hosting project, and test changing/removing the hostname while unpublished. Check duplicate-hostname rejection, a failed verification, and the held publication/subscription controls. If local development uses the same Vercel project as production, do not change/detach any existing hostname. Full TLS/publish/pause/resume and live Stripe verification remain release-gate tests in the approved pilot. Production index existence, correct Vercel project identity and credentials must be reviewed before enabling publication.

## Operator review for a persistent domain operation

A pending claim is not proof that hosting changed, nor proof it did not. The operation record stores `domainOperationId`, `domainRevision`, `domainOperationKind`, `domainOperationStartedAt` on the website. Use an authorized database read-only lookup scoped to the exact website and shop; project only the identifiers/status, `customDomain`, `domainRoutingReady` and operation fields. Do not expose ownership tokens or credentials. The operator must inspect Vercel's project domain list and the associated request outcome, confirm no outstanding mutation can still complete, and confirm the current hostname still belongs to the website. If evidence is uncertain, leave it blocked and investigate. Do not remove the claim blindly or use a timer-based repair. If a verified recovery is needed, handle as an audited, scoped compare-and-set retaining the revision and invalidating routing, with explicit operator approval. Re-run routing/ownership checks before any publish/resume. No automatic recovery or admin unlock endpoint is supplied by this patch.

Limits: this protects application routes that use the fence on the new release; old deployed code and direct provider/database edits do not participate. Do not perform concurrent hosting changes during rollout or rollback. A successful mock test does not establish real Vercel/DNS/SSL behavior. A timeout or interrupted hosting operation can require manual support review by design. Do not open paid activation until commercial launch gates are verified and Joe approves.
