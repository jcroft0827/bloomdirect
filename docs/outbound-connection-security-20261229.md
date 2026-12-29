# Release security checkpoint — December 29, 2026

## Scope

Apply on top of the December 28 production marketing release. This is a narrow
outbound-connection security patch, not a new feature or a release-flag change.

The prior transport code validated a hostname, then independently resolved it
again when opening a connection. An untrusted destination could return
different DNS answers or a redirect after the check. This is especially
important because authenticated florists can configure integrations before
publishing their storefront.

Changes:

- Resolve destinations at the actual time of each initial webhook, retry,
  POS connection test and POS export. Reject mixed public/private, malformed,
  local, reserved and transition addresses outside local development. Bound
  DNS lookup time and dial the exact checked numeric address.
- Use a single-hop, bounded HTTP(S) webhook request rather than automatic
  redirect following. Preserve the originally configured host, signed JSON
  body, headers, path/query, response status and existing retry policy. For
  HTTPS, use the original hostname for SNI and certificate verification while
  connecting to its checked IP. No pooling, redirect forwarding or response
  body buffering.
- Pin SFTP and FTP/FTPS control connections to their checked IP. Preserve
  FTPS certificate verification of the configured hostname, including explicit
  and implicit FTPS. Explicitly disallow separate FTP passive transfer hosts
  using the existing basic-ftp 6.2.1 client option. All three previously
  supported protocols remain available.
- Preserve local-development HTTP/private-network testing only when NODE_ENV
  is development and VERCEL_ENV is absent or development. A deployed preview
  has no such exception.
- Extend the security test script and add mocked connection/upload coverage.
  No new package dependencies, database migrations, platform secrets, cron
  schedule changes, payment logic, publishing policy or pricing changes.

Compatibility: webhook endpoints must use their final HTTPS URL in deployed
environments. A redirect is a failed delivery (including a same-host
redirect); configure the actual receiver URL instead. All DNS answers must be
safe, including IPv6. Invalid or unreachable destinations fail safely. We do
not retry a different IP within a single delivery attempt, avoiding an
accidental additional send after an ambiguous outcome. FTP transfer hosts
must remain the control peer; basic-ftp 6.x already defaults to that rule.

This patch addresses the application-level outbound destination boundary.
It is not a complete penetration test or an egress firewall. It does not add
SSH host-key management, change existing SFTP authentication, or encrypt
legacy plain FTP. Prefer authenticated, encrypted POS transports; plain FTP
must not be treated as secure for customer data. Verify actual integrations
on the intended hosting platform.

## Local verification (no production credentials)

Run from the repo root after extracting the ZIP. Do not overwrite unrelated
local changes; merge the release notes if they have been independently edited.

```powershell
npm run test:security
$tests = Get-ChildItem .\tests\*.test.mjs |
    Where-Object { $_.Name -ne "coupon-reservation-mongo-concurrency.test.mjs" } |
    Select-Object -ExpandProperty FullName
node --experimental-strip-types --test $tests
npx --no-install tsc --noEmit
npm run build
```

The patch workspace passed 24 security tests and all 239 executable
dependency-free regression tests. It did not have project node_modules, so
the TypeScript-dependent discount/tax tests, full TypeScript check/build,
opt-in real Mongo tests, and actual external service integration tests are
not verified here. No real charges, customer messages or live exports were
made.

1. In the isolated development environment, use the existing designated
   test SFTP integration / mailbox. Run Test Connection, then manually export
   a sandbox order and confirm the POS receives it with expected XML and no
   duplicate. Never export a test order to a real florist's mailbox.
2. If testing an owned/authorized GetBloomDirect webhook receiver, use its
   final URL and a local test event. Confirm its valid delivery and signature.
   The unit suite tests both sender paths, destination rejection, original
   TLS identity, timeout, and a local redirect that must not be followed.
3. Do not probe protected networks, real tenant endpoints or services
   belonging to other parties.
4. Keep BLOOM_NEW_WEBSITE_ACTIVATIONS=true and live coupon redemption unset
   during the security deployment. Review the diff and build, then commit
   separately. Verify Commerce Operations and actual integration health
   after the deployment. Commercial hosting eligibility and scheduled
   recovery observations remain separate release gates.

Suggested commit: Harden outbound webhook and florist POS connection safety
