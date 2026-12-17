import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  terminalCheckoutExpiry, legacyUnresolvedCheckoutFilter, isStripeRecoveryIdentity,
  matchesStripeRecoveryCandidate, buildRecoveredStripeReferenceWrite,
  matchesRecordedMerchant, matchesStripeRetrievedPayment, shouldRetryPaymentWebhook,
  isProvenPreProviderClose,
} from '../src/lib/bloom-websites/payments/paymentRecoveryPolicy.ts';

const identity = {attemptId:'BWC_123456789abc',websiteId:'a'.repeat(24),shopId:'b'.repeat(24),accountId:'acct_TEST123',
  mode:'sandbox', recoveryKey:'12345678-1234-1234-1234-123456789abc', amountCents:5000};
const candidate = {id:'pi_TEST123',accountId:identity.accountId,livemode:false,amountCents:5000,currency:'usd',status:'requires_payment_method',
  metadata:{bloomAttemptId:identity.attemptId,bloomWebsiteId:identity.websiteId,bloomShopId:identity.shopId,bloomRecoveryKey:identity.recoveryKey}};
const read = path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');

test('positive Stripe recovery requires exact frozen identity, USD amount and private recovery key',()=>{
  assert.equal(matchesStripeRecoveryCandidate(identity,candidate),true);
  for(const changes of [
    {id:'not_an_intent'},{accountId:'acct_OTHER'},{livemode:true},{amountCents:5001},{currency:'eur'},{status:'failed'},
    ...Object.keys(candidate.metadata).map(key=>({metadata:{...candidate.metadata,[key]:'wrong'}})),
  ]) assert.equal(matchesStripeRecoveryCandidate(identity,{...candidate,...changes}),false);
});
test('legacy/malformed identities are not eligible for search and cannot inject search query syntax',()=>{
  for(const change of [{accountId:''},{mode:''},{recoveryKey:''},{amountCents:0},{attemptId:"BWC_1234' OR 'x"}]){
    assert.equal(isStripeRecoveryIdentity({...identity,...change}),false);
    assert.equal(buildRecoveredStripeReferenceWrite({...identity,...change},candidate),null);
  }
});
test('positive attachment has compare-and-set tenant, mode, amount and empty reference predicates',()=>{
  const write=buildRecoveredStripeReferenceWrite(identity,candidate);
  assert.equal(write.filter.attemptId,identity.attemptId);
  assert.equal(write.filter.website,identity.websiteId);
  assert.equal(write.filter.shop,identity.shopId);
  assert.equal(write.filter.status,'payment_processing');
  assert.equal(write.filter['payment.providerAccountId'],identity.accountId);
  assert.equal(write.filter['payment.recoveryKey'],identity.recoveryKey);
  assert.equal(write.filter['payment.mode'],'sandbox');
  assert.equal(write.filter['tax.finalTotalCents'],5000);
  assert.deepEqual(write.filter['payment.providerPaymentId'],{$in:['',null]});
  assert.equal(write.update.$set['payment.providerPaymentId'],candidate.id);
  assert.equal(write.update.$set.expiresAt,null);
});
test('terminal retention date is seven days; legacy unresolved attempts are protected',()=>{
  const now=new Date('2026-12-17T00:00:00Z');
  assert.equal(terminalCheckoutExpiry(now).toISOString(),'2026-12-24T00:00:00.000Z');
  assert.deepEqual(legacyUnresolvedCheckoutFilter(),{expiresAt:{$type:'date'},$or:[
    {status:{$in:['payment_processing','payment_succeeded']}},{'inventory.status':'reserved'}]});
});
test('only an explicit pre-provider close is eligible for retryable inventory/coupon cleanup',()=>{
  assert.equal(isProvenPreProviderClose({status:'failed',lastError:{code:'PAYMENT_ABORTED_BEFORE_PROVIDER'},payment:{idempotencyKey:'claim'}}),true);
  assert.equal(isProvenPreProviderClose({status:'failed',lastError:{code:'CHECKOUT_EXPIRED'},payment:{}}),true);
  for(const attempt of [
    {status:'payment_processing',lastError:{code:'PAYMENT_ABORTED_BEFORE_PROVIDER'}},
    {status:'failed',lastError:{code:'PAYMENT_PROVIDER_OUTCOME_UNKNOWN'}},
    {status:'failed',lastError:{code:'CHECKOUT_EXPIRED'},payment:{idempotencyKey:'claim'}},
    {status:'failed',lastError:{code:'PAYMENT_ABORTED_BEFORE_PROVIDER'},payment:{providerPaymentId:'pi_TEST123'}},
  ]) assert.equal(isProvenPreProviderClose(attempt),false);
});
test('lookup or cancellation cannot substitute another merchant connection/account',()=>{
  const merchant={id:'original',providerAccountId:'acct_TEST123'};
  assert.equal(matchesRecordedMerchant({merchantConnectionId:'original',providerAccountId:'acct_TEST123'},merchant),true);
  assert.equal(matchesRecordedMerchant({merchantConnectionId:'other',providerAccountId:'acct_TEST123'},merchant),false);
  assert.equal(matchesRecordedMerchant({merchantConnectionId:'original',providerAccountId:'acct_OTHER'},merchant),false);
  assert.equal(matchesRecordedMerchant({},merchant),false);
});
test('processor confirmation must match intended ID, USD, amount, mode and actual received amount',()=>{
  const expected={providerPaymentId:'pi_TEST123',amountCents:5000,mode:'sandbox'};
  const retrieved={providerPaymentId:'pi_TEST123',amountCents:5000,currency:'USD',status:'succeeded',receivedAmountCents:5000,livemode:false};
  assert.equal(matchesStripeRetrievedPayment(expected,retrieved),true);
  for(const change of [{providerPaymentId:'pi_OTHER'},{currency:'EUR'},{amountCents:4999},{receivedAmountCents:0},{livemode:true}]){
    assert.equal(matchesStripeRetrievedPayment(expected,{...retrieved,...change}),false);
  }
  assert.equal(matchesStripeRetrievedPayment(expected,{...retrieved,status:'requires_payment_method',receivedAmountCents:0}),true);
});
test('unexpected webhook failures retry; only proven terminal or ordinary waiting events acknowledge',()=>{
  for(const code of [undefined,'COUPON_TERMINAL_CLEANUP_FAILED','PAYMENT_TERMINAL_CLEANUP_FAILED','PAYMENT_AMOUNT_MISMATCH']){
    assert.equal(shouldRetryPaymentWebhook('payment_intent.succeeded',code),true);
    assert.equal(shouldRetryPaymentWebhook('payment_intent.canceled',code),true);
  }
  assert.equal(shouldRetryPaymentWebhook('payment_intent.succeeded','PAYMENT_NOT_SUCCEEDED'),true);
  assert.equal(shouldRetryPaymentWebhook('payment_intent.processing','PAYMENT_NOT_SUCCEEDED'),false);
  assert.equal(shouldRetryPaymentWebhook('payment_intent.canceled','PAYMENT_CANCELED'),false);
});
test('all provider calls share ambiguity guard; missing reference never triggers new create',()=>{
  const prepare=read('src/lib/bloom-websites/payments/prepareBloomWebsitePayment.ts');
  assert.ok(prepare.indexOf('providerRequestStarted = true;') < prepare.indexOf('await paymentProvider.createPayment('));
  assert.match(prepare,/if \(providerRequestStarted\)/);
  assert.match(prepare,/"payment.providerPaymentId": \{ \$in: \["", null, payment.providerPaymentId\] \}/);
  const recover=read('src/lib/bloom-websites/payments/reconcileMissingStripePaymentReferences.ts');
  assert.match(recover,/findExistingStripePaymentReference\(identity\)/);
  assert.doesNotMatch(recover,/createPayment\(|releaseCouponUse\(|releaseBloomWebsiteInventory\(/);
  const provider=read('src/lib/bloom-websites/payments/providers/stripe.ts');
  const search=provider.slice(provider.indexOf('export async function findExistingStripePaymentReference'),provider.indexOf('export const bloomStripePaymentProvider'));
  assert.match(search,/result.has_more \|\| result.data.length !== 1/);
  assert.match(search,/paymentIntents.retrieve\(/);
  assert.doesNotMatch(search,/paymentIntents.create\(/);
});
test('claim and inventory reservation stop TTL; orphan inventory stays held; legacy guard precedes search',()=>{
  const claim=read('src/lib/bloom-websites/payments/buildCheckoutPaymentClaim.ts');
  assert.match(claim,/status: "payment_processing",\s*expiresAt: null/);
  const stock=read('src/lib/bloom-websites/bloomWebsiteInventoryReservations.ts');
  assert.match(stock,/"inventory.status": "reserved",\s*expiresAt: null/);
  assert.doesNotMatch(stock,/export async function releaseExpiredBloomWebsiteInventoryReservations/);
  const recovery=read('src/lib/bloom-websites/payments/recoverExpiredBloomWebsiteInventoryReservations.ts');
  const orphan=recovery.slice(recovery.indexOf('if (!attempt)'),recovery.indexOf('if (attempt.status === "order_committed")'));
  assert.match(orphan,/held_orphan_for_review/);
  assert.doesNotMatch(orphan,/releaseBloomWebsiteInventory\(/);
  const cron=read('src/lib/bloom-websites/payments/reconcileBloomWebsitePaymentAttempts.ts');
  assert.ok(cron.indexOf('await BloomWebsiteCheckoutAttempt.updateMany(legacyUnresolvedCheckoutFilter()') < cron.indexOf('await reconcileMissingStripePaymentReferences('));
});
test('before-provider failure closes claim before releasing holds and schedules TTL only after release',()=>{
  const prepare=read('src/lib/bloom-websites/payments/prepareBloomWebsitePayment.ts');
  const close=prepare.indexOf('const closed = await BloomWebsiteCheckoutAttempt.updateOne(');
  const coupon=prepare.indexOf('await releaseCouponUse(',close);
  const inventory=prepare.indexOf('await releaseBloomWebsiteInventory(',coupon);
  const expiry=prepare.indexOf('expiresAt: terminalCheckoutExpiry()',inventory);
  assert.ok(close>=0 && coupon>close && inventory>coupon && expiry>inventory);
  assert.match(prepare,/"lastError.code": "PAYMENT_ABORTED_BEFORE_PROVIDER"/);
});
