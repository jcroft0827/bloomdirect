# Recovery job monitoring — December 17, 2026

Install on top of the Commerce Operations patch. The existing protected jobs, checkout/publishing policies, environment variables and cron schedules are unchanged. No deployment.

## Monitoring

Commerce Operations now includes **Recovery job health** for the two existing endpoints:
- BloomWebsites commerce recovery — /api/internal/bloomwebsites/commerce-recovery
- GetBloomDirect webhook retries — /api/internal/webhooks/retry

Each authorized invocation attempts to persist its own RecoveryJobRun record before recovery work. A terminal compare-and-set write records the actual job completion or failure, with aggregate allowlisted numeric counters and fixed diagnostic codes. Overlapping invocations never overwrite another run's outcome; a late older completion cannot replace the newer invocation's start-order record. There is no new scheduler lock, duplicate-job behavior change, mutation button, public monitoring API, or automatic alert.

A new monitoring-only collection stores no customer details, credentials, payment/order IDs, webhook destination, payload, signatures or raw errors. A TTL index on startedAt retains approximately 30 days of telemetry. No commerce record expires because of this change. Writes are best effort and log only a generic monitoring error on failure; the worker continues and its real result/error is preserved. Missing telemetry is not proof the job did not run. The dashboard independently reports unavailable data and recognizes runs with no finish after 10 minutes (both route maxDuration settings are 300 seconds).

Commerce metrics distinguish ordinary waiting/terminal card outcomes from unexpected payment exceptions, unresolved reference observations, inventory held/error observations and dispatch review/interruption. Webhook metrics preserve the existing retry behavior and separately count selected, actually claimed, delivered, failed, inactive-access skipped and stale requeued logs. A bounded observational query counts due retryable failures remaining (not exhausted or future retries); if unavailable, the count is unknown, not zero. A run that completed but reported outstanding issues is labeled completed with attention; it does not mean the whole job threw. Counters may count the same record across commerce passes, and successful provider responses do not prove delivery/import. Existing response compatibility is retained (webhook retried field still reports selected count).

Admin page displays latest state, last observed start, last completed execution (including attention), last clean completion, duration, per-run counters and five recent invocations. Observed statuses include completed, attention, failed, running, interrupted/no finish, overdue, unknown and not observed. The active schedule label is derived from the bundled vercel.json, not the example or a live scheduler query. Existing active project schedules are daily at 09:17 UTC (commerce) and 09:47 UTC (webhooks). Daily observations become overdue 26 hours after last start; recognized frequent schedules become overdue after cadence plus 15 minutes. Unrecognized schedules have no inferred deadline. Local/manual runs update observations too; they are not proof of automatic scheduler operation. Future deployment verification remains essential, including reviewing whether daily recovery cadence is fast enough; the separate frequent-schedule example is unchanged.

## Local verification

Stop dev server, extract into the project root, overwrite included files, then:

```powershell
npx --no-install tsc --noEmit

$couponTests = Get-ChildItem .\tests\coupon-*.test.mjs |
    Where-Object { $_.Name -ne "coupon-reservation-mongo-concurrency.test.mjs" } |
    Select-Object -ExpandProperty FullName
node --experimental-strip-types --test $couponTests tests/checkout-payment-policy.test.mjs tests/payment-recovery-policy.test.mjs tests/post-payment-dispatch.test.mjs tests/commerce-operations.test.mjs tests/recovery-job-health.test.mjs

npm run test:security
npm run test:fulfillment

$env:BLOOM_RUN_COUPON_MONGO_TESTS = "1"
node --env-file=.env.local --experimental-strip-types --test tests/coupon-reservation-mongo-concurrency.test.mjs
Remove-Item Env:BLOOM_RUN_COUPON_MONGO_TESTS

npm run build
```

Expected: 150 coupon/payment/dispatch/operations/monitoring tests + 6 security + 3 fulfillment + 8 isolated Mongo = 167. Scratch: 153/153 available tests passed; six existing tax-line tests require installed TypeScript and eight Mongo tests require an isolated database. New real Mongo subtest uses the actual RecoveryJobRun model and shared write builders in a disposable scratch collection: tests independent overlapping invocations, older late finish, wrong-job and repeated terminal finish rejection, and allowlisted metrics. Syntax checked, not executed here. Full local TypeScript and Next build, browser rendering and real protected endpoint checks remain required.

## Manual development testing

1. With the isolated development database, sign in as admin and go to Commerce Operations. The new two cards should show not yet observed if no monitored invocation has happened. Expand recent history; refresh. Verify existing four exception categories remain available.
2. Visit both local job endpoints without the authorization header; they must return HTTP 401 and should not create run telemetry.
3. Only if the local database and connected destinations are exclusively sandbox/test (Stripe test keys, controlled email addresses, POS mailbox and webhook URLs), run the authorized local commerce recovery endpoint. It may actually perform recovery, send pending notifications/POS exports, or finalize sandbox orders. If any destination/data is in doubt, skip this live integration test and report it as pending. The opt-in synthetic Mongo and pure tests do not send anything.
4. If all retryable webhook records in the development database point at approved test receivers, also run the local webhook retry endpoint. It may send real outbound HTTP requests to those configured URLs even when the server is local. Otherwise skip that authorized run. Do not use any production database, live Stripe key, actual florist endpoints, or real customer addresses.

Optional PowerShell for the authorized local request (assumes npm run dev is running on port 3000 and the existing configured secret is in .env.local). The secret is captured into a variable, never printed. Do not send it in chat. Substitute .env if that is your existing local configuration file.

```powershell
$secret = node --env-file=.env.local -p "process.env.CRON_SECRET || process.env.INTERNAL_CRON_SECRET || ''"
if ([string]::IsNullOrWhiteSpace($secret)) { throw "No local cron secret configured" }
try {
    Invoke-RestMethod -Uri "http://localhost:3000/api/internal/bloomwebsites/commerce-recovery" -Headers @{ Authorization = "Bearer $secret" } | Select-Object success
    # Only uncomment after verifying all webhook destinations are test receivers:
    # Invoke-RestMethod -Uri "http://localhost:3000/api/internal/webhooks/retry" -Headers @{ Authorization = "Bearer $secret" } | Select-Object success
} finally {
    Remove-Variable secret -ErrorAction SilentlyContinue
}
```

5. Return to Commerce Operations, refresh and confirm a new completed or attention run, timestamp, duration and counters. Run again only if the test environment remains isolated; history should show distinct invocations. A failed/attention result must not be hidden. Use the synthetic tests for interruption and failure scenarios instead of deliberately corrupting paid test orders or breaking remote credentials.
6. Verify signed-out and ordinary florist users still cannot view admin monitoring. No production rollout.

## Remaining
- Persistent per-case manual reconciliation procedure and external proactive alerts (not implemented here). A dashboard cannot alert Joe when he is away.
- Validate actual scheduling and appropriate cadence in a controlled deployment only when explicitly approved, verify end-to-end Stripe missing-reference and POS/Resend recovery cases, review uncertainty and exceptions, regression test standard GetBloomDirect and plan rollback. Keep new website publishing, live coupon redemption and Fiserv disabled.
