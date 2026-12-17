import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkoutPaymentUnavailableMessage, resolveCheckoutPaymentMode, isApprovedSandboxDatabase, isDevelopmentCheckout } from '../src/lib/bloom-websites/payments/checkoutPaymentPolicy.ts';
const dev = { NODE_ENV:'development', STRIPE_SECRET_KEY:'sk_test_example123' };
const prod = { NODE_ENV:'production', VERCEL_ENV:'production', STRIPE_SECRET_KEY:'sk_live_example123' };
const base = { provider:'stripe', status:'preview', domainVerified:false, hostMatches:false, sandboxAuthorized:true, env:dev };
const mode = overrides => resolveCheckoutPaymentMode({...base,...overrides});
test('development owner sandbox requires safe authorization; no admin role is required', () => {
 assert.equal(mode({}), 'sandbox');
 assert.equal(mode({sandboxAuthorized:false}), null);
 assert.equal(mode({status:'live'}), 'sandbox');
 assert.equal(mode({status:'paused'}), null);
 assert.equal(mode({status:undefined}), null);
 assert.equal(mode({provider:'fiserv'}), null);
 assert.equal(mode({env:{...dev, STRIPE_SECRET_KEY:prod.STRIPE_SECRET_KEY}}), null);
});
test('production requires live Stripe key, live site, verified domain and matching host', () => {
 const live = {env:prod,status:'live',domainVerified:true,hostMatches:true,sandboxAuthorized:false};
 assert.equal(mode(live), 'live');
 for (const invalid of [{status:'preview'}, {status:'paused'}, {domainVerified:false}, {hostMatches:false}, {provider:'fiserv'}, {env:{...prod,STRIPE_SECRET_KEY:dev.STRIPE_SECRET_KEY}}]) {
  assert.equal(mode({...live,...invalid,sandboxAuthorized:true}), null);
 }
});
test('deployed previews cannot use sandbox or live checkout', () => {
 for (const vercel of ['preview','production']) assert.equal(mode({env:{...dev,VERCEL_ENV:vercel}}),null);
 assert.equal(mode({env:{...prod,VERCEL_ENV:'preview'},status:'live',domainVerified:true,hostMatches:true}),null);
 assert.equal(isDevelopmentCheckout({NODE_ENV:'production'}),false);
});
test('isolated database must be connected and match the configured development database', () => {
 const safe={mongoUri:'mongodb+srv://cluster0.rmbl0eo.mongodb.net/BloomDirectDev',databaseName:'BloomDirectDev',connected:true};
 assert.equal(isApprovedSandboxDatabase(safe),true);
 assert.equal(isApprovedSandboxDatabase({...safe,mongoUri:'mongodb+srv://cluster0.rmbl0eo.mongodb.net',databaseName:'test'}),true);
 for (const invalid of [{connected:false},{databaseName:'production'},{mongoUri:'mongodb+srv://other.example/BloomDirectDev'},{mongoUri:'mongodb+srv://cluster0.rmbl0eo.mongodb.net/other'},{mongoUri:'invalid'}]) assert.equal(isApprovedSandboxDatabase({...safe,...invalid}),false);
});
const read = path=>readFileSync(new URL(`../${path}`,import.meta.url),'utf8');
test('route authorizes preparation before inventory/payment work; service rechecks before returning existing intent',()=>{
 const route=read('src/app/api/websites/storefront/[previewSlug]/checkout/payment/prepare/route.ts');
 const service=read('src/lib/bloom-websites/payments/prepareBloomWebsitePayment.ts');
 assert.ok(route.indexOf('if (!paymentMode)')<route.indexOf('await prepareBloomWebsitePayment('));
 assert.ok(service.indexOf('if (!sandboxAllowed && !liveAllowed)')<service.indexOf('await providerClient.retrievePayment('));
 assert.match(route,/sandboxAuthorized: ownerSandboxAuthorized \|\| tokenSandboxAuthorized/);
 const gate=read('src/lib/bloom-websites/coupons/authorizeCouponSandboxPreparation.ts');
 assert.match(gate,/databaseReady: couponOwnerSandboxDatabaseReady\(\)/);
});
test('production sandbox stays hidden; coupon preview is gated independently',()=>{
 const sandbox=read('src/app/api/websites/storefront/[previewSlug]/checkout/coupon-test-status/route.ts');
 assert.match(sandbox,/if \(!isDevelopmentCheckout\(\)\).*status: 404/);
 assert.ok(sandbox.indexOf('if (!isDevelopmentCheckout())')<sandbox.indexOf('await connectToDB()'));
 const preview=read('src/app/api/websites/storefront/[previewSlug]/checkout/coupon-preview/route.ts');
 assert.match(preview,/if \(!isDevelopmentCheckout\(\) && !isLiveCouponRedemptionEnabled\(\)\).*status: 404/);
 assert.ok(preview.indexOf('if (!isDevelopmentCheckout() && !isLiveCouponRedemptionEnabled())')<preview.indexOf('await connectToDB()'));
 assert.match(preview,/if \(!canRedeemCheckoutCoupon\(paymentMode\)\)/);
 const ui=read('src/components/websites/storefront/BloomWebsitePaymentCheckout.tsx');
 assert.match(ui,/if \(process.env.NODE_ENV !== "development"\) return;[\s\S]*?checkout\/coupon-test-status/);
 assert.match(ui,/liveCouponsEnabled \|\| process.env.NODE_ENV === "development"\) && !formLocked/);
 assert.match(ui,/process.env.NODE_ENV === "development" && !couponTestEnabled/);
});

test('unavailable payments explain non-live status and preserve generic live failure wording', () => {
 for (const status of ['preview','paused']) assert.equal(checkoutPaymentUnavailableMessage(status), 'Payments are only available for live websites.');
 for (const status of ['live',undefined]) assert.equal(checkoutPaymentUnavailableMessage(status), 'Payments are not available for this storefront.');
 assert.match(read('src/app/api/websites/storefront/[previewSlug]/checkout/payment/prepare/route.ts'), /error: checkoutPaymentUnavailableMessage\(website.status\)/);
 assert.match(read('src/lib/bloom-websites/payments/prepareBloomWebsitePayment.ts'), /"PAYMENT_UNAVAILABLE", checkoutPaymentUnavailableMessage\(preflight.website.status\)/);
});
