import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  subscriptionIsTerminal, subscriptionBindingAllowed,
  billingSnapshotFilter, clearPendingCheckout,
} from '../src/lib/bloom-websites/billing/subscriptionActivationPolicy.ts';

const read = p => readFileSync(new URL('../'+p,import.meta.url),'utf8');
const billing = {customerId:'cus_test', subscriptionId:'sub_old', status:'canceled', pendingCheckoutId:'attempt_new'};
const attempt = {billing, customerId:'cus_test', subscriptionId:'sub_new', attemptId:'attempt_new'};

test('only irreversible terminal subscriptions permit new checkout',()=>{
  for (const status of ['canceled','incomplete_expired']) assert.equal(subscriptionIsTerminal(status),true);
  for (const status of [undefined,'','active','trialing','past_due','unpaid','paused','incomplete','unknown']) {
    assert.equal(subscriptionIsTerminal(status),false);
  }
});
test('old subscription can never replace a newer linked subscription',()=>{
  assert.equal(subscriptionBindingAllowed({...attempt,billing:{...billing,subscriptionId:'sub_new',status:'active'},subscriptionId:'sub_old',attemptId:'attempt_old'}),false);
});
test('new subscription requires a matching durable claim and customer',()=>{
  assert.equal(subscriptionBindingAllowed(attempt),true);
  for (const changes of [{attemptId:''},{attemptId:'wrong'},{customerId:'cus_wrong'},{billing:{...billing,status:'unpaid'}}]) {
    assert.equal(subscriptionBindingAllowed({...attempt,...changes}),false);
  }
});
test('first subscription requires claim; preexisting linked subscription can still sync',()=>{
  const first={...billing,subscriptionId:'',status:''};
  assert.equal(subscriptionBindingAllowed({...attempt,billing:first}),true);
  assert.equal(subscriptionBindingAllowed({...attempt,billing:{...first,pendingCheckoutId:''}}),false);
  assert.equal(subscriptionBindingAllowed({...attempt,subscriptionId:'sub_old',attemptId:undefined}),true);
});
test('CAS distinguishes legacy missing fields from initialized empty values',()=>{
  const old=billingSnapshotFilter({});
  assert.deepEqual(old['billing.syncRevision'],{$exists:false});
  assert.deepEqual(old['billing.pendingCheckoutId'],{$exists:false});
  const fresh=billingSnapshotFilter({...billing,syncRevision:'rev'});
  assert.equal(fresh['billing.syncRevision'],'rev');
  assert.equal(fresh['billing.pendingCheckoutId'],'attempt_new');
  assert.equal(billingSnapshotFilter({pendingCheckoutId:''})['billing.pendingCheckoutId'],'');
  assert.equal(clearPendingCheckout['billing.pendingCheckoutId'],'');
});
test('checkout claims before provider creation; idempotency is scoped to the claim',()=>{
  const s=read('src/app/api/websites/billing/checkout/route.ts');
  assert.ok(s.indexOf('const claim = await BloomWebsite.updateOne') < s.indexOf('stripe.checkout.sessions.create'));
  assert.match(s,/\.\.\.billingSnapshotFilter\(billing\)/);
  assert.match(s,/claim\.matchedCount !== 1/);
  assert.match(s,/idempotencyKey: `bloomwebsites-checkout-\$\{attemptId\}`/);
  assert.match(s,/sessionCreationStarted = true;\s*const checkout = await stripe\.checkout\.sessions\.create/);
  assert.match(s,/if \(!sessionCreationStarted\)/);
});
test('existing open checkout is resumed; a different plan requires provider-confirmed closure',()=>{
  const s=read('src/app/api/websites/billing/checkout/route.ts');
  assert.match(s,/pending\.status === "open" && billing\.pendingCheckoutPeriod === billingPeriod/);
  assert.match(s,/stripe\.checkout\.sessions\.expire\(pending\.id\)/);
  assert.match(s,/!subscriptionIsTerminal\(subscription\.status\)/);
  assert.match(s,/pending\.status !== "expired"/);
  assert.match(s,/candidates\.length === 1/);
});
test('sync reads Stripe after the database snapshot and retries conflicting writes',()=>{
  const s=read('src/lib/bloom-websites/billing/syncBloomWebsiteSubscription.ts');
  assert.ok(s.indexOf('await BloomWebsite.findOne') < s.indexOf('await stripe.subscriptions.retrieve(id)'));
  assert.match(s,/subscriptionBindingAllowed/);
  assert.match(s,/\.\.\.billingSnapshotFilter\(billing\)/);
  assert.match(s,/syncRevision": randomUUID\(\)/);
  assert.match(s,/for \(let retry = 0; retry < 4; retry\+\+\)/);
  assert.match(s,/throw new Error\("BloomWebsites subscription changed concurrently/);
  assert.doesNotMatch(s,/website\.save\(/);
});
test('site activation still respects launch hold and isolated test environment',()=>{
  const s=read('src/app/api/websites/billing/checkout/route.ts');
  assert.match(s,/areNewBloomWebsiteActivationsPaused\(\)/);
  assert.match(s,/isApprovedSandboxDatabase/);
  assert.match(s,/isStripeLiveCheckout\(\) && !isStripeTestCheckout\(\)/);
});
test('checkout return cannot claim success solely from a query parameter',()=>{
  const s=read('src/app/dashboard/websites/launch/page.tsx');
  assert.match(s,/checkoutSession\.status === "complete"/);
  assert.match(s,/billingResult === "activated" && \(\s*bloomWebsiteSubscriptionHasAccess/);
});
