import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { captureCouponTerms, buildCouponReservationWrite, buildCouponEditFilter } from '../src/lib/bloom-websites/coupons/evaluateCoupon.ts';
import { buildCheckoutPaymentClaim } from '../src/lib/bloom-websites/payments/buildCheckoutPaymentClaim.ts';

const base = {code:'SAVE10', discountType:'percentage', amount:1000, minimumMerchandiseCents:0, startsAt:null, expiresAt:null, usageLimit:1, redemptionCount:0, isActive:true};
const now = new Date('2026-12-16T12:00:00Z');
const terms = captureCouponTerms(base);
const reservation = (overrides={}) => buildCouponReservationWrite({
  terms, attemptId:'checkout_aaaaaaaa', merchandiseSubtotalCents:10000, expectedDiscountCents:1000,
  now, holdUntil:new Date(now.getTime()+600000), ...overrides,
});

test('reservation matches every evaluated financial term and tenant caller adds scope', () => {
  const write = reservation();
  for (const [key, value] of Object.entries(terms)) assert.deepEqual(write.filter[key], value);
  assert.equal(write.filter['reservations.attemptId'].$ne, 'checkout_aaaaaaaa');
  assert.equal(write.filter.redeemedAttemptIds.$ne, 'checkout_aaaaaaaa');
  assert.equal(write.update.$push.reservations.termsKey, write.termsKey);
});
test('reservation rechecks active state, eligibility and the exact amount', () => {
  for (const override of [
    {terms:{...terms,isActive:false}},
    {terms:{...terms,minimumMerchandiseCents:10001}},
    {terms:{...terms,startsAt:new Date('2026-12-17')}},
    {terms:{...terms,expiresAt:new Date('2026-12-15')}},
    {expectedDiscountCents:999},
    {merchandiseSubtotalCents:20000},
  ]) assert.equal(reservation(override),null);
});
test('end date is inclusive and Mongo reevaluates its exclusive boundary', () => {
  const write = reservation({terms:{...terms,startsAt:new Date('2026-12-16'),expiresAt:new Date('2026-12-16')}});
  assert.deepEqual(write.filter.$expr.$and[0], {$lte:[new Date('2026-12-16'),'$$NOW']});
  assert.deepEqual(write.filter.$expr.$and[1], {$lt:['$$NOW',new Date('2026-12-17')]});
  assert.equal(reservation({terms:{...terms,expiresAt:new Date('2026-12-16')},now:new Date('2026-12-17')}),null);
});
test('capacity counts both reservations and redeemed uses without ignoring expired holds', () => {
  const expr = reservation().filter.$expr;
  assert.deepEqual(expr.$and[0],{$lt:[{$size:{$ifNull:['$reservations',[]]}},500]});
  assert.deepEqual(expr.$and[1].$or[1],{$lt:[{$add:['$redemptionCount',{$size:{$ifNull:['$reservations',[]]}}]},'$usageLimit']});
});
test('same terms retry has stable key but different financial terms do not', () => {
  assert.equal(reservation().termsKey,reservation({holdUntil:new Date(now.getTime()+1200000)}).termsKey);
  assert.notEqual(reservation().termsKey,reservation({terms:{...terms,usageLimit:2}}).termsKey);
  assert.notEqual(reservation().termsKey,reservation({terms:{...terms,amount:2000},expectedDiscountCents:2000}).termsKey);
});
test('coupon term edits require no pending reservations; core edits also require no completed uses', () => {
  for (const change of [{code:'SAVE20'},{discountType:'fixed'},{amount:2000},{minimumMerchandiseCents:2500},{startsAt:now},{expiresAt:now},{usageLimit:2}]) {
    assert.deepEqual(buildCouponEditFilter(terms,{...terms,...change})['reservations.0'],{$exists:false});
  }
  assert.equal(buildCouponEditFilter(terms,{...terms,amount:2000}).redemptionCount,0);
  assert.equal('redemptionCount' in buildCouponEditFilter(terms,{...terms,usageLimit:2}),false);
});
test('pause and description-only changes do not require releasing a protected hold', () => {
  const filter = buildCouponEditFilter(terms,{...terms,isActive:false});
  assert.equal('reservations.0' in filter,false);
  assert.equal(filter.isActive,true);
  assert.deepEqual(filter.$expr,{$lte:[{$add:['$redemptionCount',{$size:{$ifNull:['$reservations',[]]}}]},1]});
});
test('one payment claim contains the matching order, discount, tip and tax fields', () => {
  const tax={calculation:{provider:'bloom_native',providerCalculationId:'calc-1',taxableSubtotalCents:9000},inputFingerprint:'a'.repeat(64),tipCents:500,taxAmountCents:720,finalTotalCents:10220};
  const couponSnapshot={code:'SAVE10',discountCents:1000};
  const checkoutSnapshot={totals:{subtotalCents:10000}};
  const claim=buildCheckoutPaymentClaim({attemptId:'attempt',reservationId:'reservation',tax,checkoutSnapshot,couponSnapshot,provider:'stripe',providerAccountId:'acct_TEST123',paymentMode:'sandbox',recoveryKey:'12345678-1234-1234-1234-123456789abc',merchantConnectionId:'merchant',paymentIdempotencyKey:'payment',paymentStartedAt:now});
  assert.deepEqual(claim.filter,{_id:'attempt',status:'validated','inventory.status':'reserved','inventory.reservation':'reservation'});
  const set=claim.update.$set;
  assert.equal(set.status,'payment_processing');
  assert.equal(set['payment.amountCents'],set['tax.finalTotalCents']);
  assert.equal(set['tax.taxAmountCents'],720);
  assert.equal(set['tip.amountCents'],500);
  assert.equal(set['tax.calculationSnapshot'],tax.calculation);
  assert.equal(set.checkoutSnapshot,checkoutSnapshot);
  assert.equal(set.couponSnapshot,couponSnapshot);
});
const read = p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
test('tax calculation is read-only and payment service has exactly one financial claim', () => {
  const tax=read('src/lib/bloom-websites/tax/calculateBloomWebsiteCheckoutTax.ts');
  assert.doesNotMatch(tax,/BloomWebsiteCheckoutAttempt\.(?:updateOne|findOneAndUpdate|findByIdAndUpdate)/);
  const service=read('src/lib/bloom-websites/payments/prepareBloomWebsitePayment.ts');
  assert.match(service,/buildCheckoutPaymentClaim\(\{[\s\S]*checkoutSnapshot: frozenCheckoutSnapshot,[\s\S]*couponSnapshot/);
  assert.match(service,/findOneAndUpdate\(\s*claim.filter, claim.update/);
  assert.ok(service.indexOf('if (!claimedAttempt)') < service.indexOf('await reserveCouponUse('));
});
test('coupon and status mutations use protected write predicates rather than read-save', () => {
  const route=read('src/app/api/websites/coupons/route.ts');
  assert.match(route,/buildCouponEditFilter\(previous, next\)/);
  assert.match(route,/\$set: \{ isActive: record.isActive \}/);
  assert.doesNotMatch(route,/existing\.save\(/);
  const reserve=read('src/lib/bloom-websites/coupons/reserveCouponUse.ts');
  assert.match(reserve,/buildCouponReservationWrite\(/);
  assert.match(reserve,/updateOne\(\{ \.\.\.scope, \.\.\.write.filter \}, write.update\)/);
  assert.match(reserve,/\$elemMatch: \{ attemptId, termsKey: write.termsKey \}/);
});

test('a lost last-slot race clears the stale discount and requires customer review', () => {
  const ui=read('src/components/websites/storefront/BloomWebsitePaymentCheckout.tsx');
  assert.match(ui,/prepared\?\.code === "COUPON_CAPACITY_UNAVAILABLE"[\s\S]*?clearStoredAttempt\(\)/);
  assert.match(ui,/if \(prepared\?\.code === "COUPON_CAPACITY_UNAVAILABLE"\) \{[\s\S]*?setCouponPreview\(null\)/);
});
