import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canRedeemCheckoutCoupon, isLiveCouponRedemptionEnabled, resolveCheckoutPaymentMode, meetsUsdCheckoutMinimum } from '../src/lib/bloom-websites/payments/checkoutPaymentPolicy.ts';

const prod = {NODE_ENV:'production',VERCEL_ENV:'production',STRIPE_SECRET_KEY:'sk_live_example123'};
const enabled = {...prod,BLOOM_LIVE_COUPON_REDEMPTION:'true'};
const dev = {NODE_ENV:'development',STRIPE_SECRET_KEY:'sk_test_example123'};
const base = {provider:'stripe',status:'live',domainVerified:true,hostMatches:true,sandboxAuthorized:false};
const eligible = (env, extra = {}) => canRedeemCheckoutCoupon(resolveCheckoutPaymentMode({...base,...extra,env}),env);
test('production coupon release defaults off and requires explicit true', () => {
 for (const value of [undefined,'false','TRUE','1',' true ']) assert.equal(isLiveCouponRedemptionEnabled({...prod,BLOOM_LIVE_COUPON_REDEMPTION:value}),false);
 assert.equal(eligible(prod),false);
 assert.equal(eligible(enabled),true);
});
test('release cannot authorize unpublished, paused, wrong-host or unverified storefronts', () => {
 for (const extra of [{status:'preview'},{status:'paused'},{hostMatches:false},{domainVerified:false},{provider:'fiserv'}]) assert.equal(eligible(enabled,extra),false);
});
test('sandbox is still development-only, independent of live coupon switch', () => {
 assert.equal(eligible(dev,{status:'preview',domainVerified:false,hostMatches:false,sandboxAuthorized:true}),true);
 assert.equal(eligible(dev,{status:'preview',sandboxAuthorized:false}),false);
 assert.equal(canRedeemCheckoutCoupon('sandbox',enabled),false);
 assert.equal(canRedeemCheckoutCoupon('sandbox',{...dev,VERCEL_ENV:'preview'}),false);
 assert.equal(eligible({...enabled,STRIPE_SECRET_KEY:dev.STRIPE_SECRET_KEY}),false);
 assert.equal(eligible({...enabled,VERCEL_ENV:'preview'}),false);
 assert.equal(isLiveCouponRedemptionEnabled({...dev,BLOOM_LIVE_COUPON_REDEMPTION:'true'}),false);
});
test('USD checkout minimum rejects free and sub-minimum totals without increasing charge', () => {
 for (const n of [0,1,49,-1,49.99,NaN,Infinity]) assert.equal(meetsUsdCheckoutMinimum(n),false);
 for (const n of [50,51,100,1500]) assert.equal(meetsUsdCheckoutMinimum(n),true);
});
const read = path => readFileSync(new URL('../'+path, import.meta.url),'utf8');
test('minimum guard runs before reserving inventory, coupon or creating processor payment', () => {
 const service = read('src/lib/bloom-websites/payments/prepareBloomWebsitePayment.ts');
 const guard = service.indexOf('if (!meetsUsdCheckoutMinimum(tax.finalTotalCents))');
 assert.ok(guard >= 0);
 for (const entry of ['await reserveBloomWebsiteInventory(', 'await reserveCouponUse(', 'await paymentProvider.createPayment(']) assert.ok(service.indexOf(entry)>guard);
});
test('both coupon endpoints and deep preparation use the shared release gate', () => {
 for (const endpoint of ['coupon-preview','payment/prepare']) {
  assert.match(read('src/app/api/websites/storefront/[previewSlug]/checkout/'+endpoint+'/route.ts'),/!canRedeemCheckoutCoupon\(paymentMode\)/);
 }
 assert.match(read('src/lib/bloom-websites/payments/prepareBloomWebsitePayment.ts'),/if \(couponCode && !canRedeemCheckoutCoupon\(paymentMode\)\)/);
});
test('confirmed payment summary uses authoritative discount, not preview amount', () => {
 const ui=read('src/components/websites/storefront/BloomWebsitePaymentCheckout.tsx');
 assert.match(ui,/displayTotals \? displayTotals.coupon : activeCouponPreview/);
 assert.match(ui,/formatMoneyFromCents\(displayedCoupon.discountCents\)/);
 const service=read('src/lib/bloom-websites/payments/prepareBloomWebsitePayment.ts');
 assert.match(service,/coupon: frozenCoupon \? \{ code: frozenCoupon.code, discountCents: frozenCoupon.discountCents \}/);
 assert.match(service,/coupon: couponSnapshot \? \{ code: couponSnapshot.code, discountCents: couponSnapshot.discountCents \}/);
});
test('coupon deletion is atomic and cannot delete a pending or completed redemption', () => {
 const route=read('src/app/api/websites/coupons/route.ts');
 assert.match(route,/deleteOne\(\{[\s\S]*?redemptionCount: 0, "reservations.0": \{ \$exists: false \}/);
 assert.match(route,/deleted.deletedCount !== 1/);
});
