import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  BLOOM_WEBSITE_INTRO_START_MS as start, BLOOM_WEBSITE_INTRO_END_MS as end,
  BLOOM_WEBSITE_INTRO_QUOTE_ID as introId, BLOOM_WEBSITE_INTRO_SESSION_SECONDS,
  BLOOM_WEBSITE_INTRO_ANNUAL_DISCOUNT_CENTS,
  bloomWebsiteCheckoutQuote as quote, subscriptionHistoryBlocksIntro,
  introOfferWindowOpen, checkoutQuoteAcknowledged, checkoutPriceMatchesQuote,
  introCouponMatchesOffer, checkoutSessionMatchesQuote,
} from '../src/lib/bloom-websites/billing/plans.ts';
import { isLocalIntroOfferTest } from '../src/lib/bloom-websites/payments/checkoutPaymentPolicy.ts';
import { billingSnapshotFilter, clearPendingCheckout } from '../src/lib/bloom-websites/billing/subscriptionActivationPolicy.ts';
const read = p => readFileSync(new URL('../'+p,import.meta.url),'utf8');
const annual = (nowMs=start, billing={}, isolatedTestOverride=false) => quote({billingPeriod:'annual',nowMs,billing,isolatedTestOverride});
const regular = annual(start-1);
const intro = annual();
const expiry=Math.floor(start/1000)+BLOOM_WEBSITE_INTRO_SESSION_SECONDS;
const coupon={valid:true,livemode:true,currency:'usd',amount_off:35000,percent_off:null,duration:'once',applies_to:{products:['prod_websites']},redeem_by:null};
const price={active:true,livemode:true,currency:'usd',unit_amount:134900,type:'recurring',billing_scheme:'per_unit',recurring:{interval:'year',interval_count:1,usage_type:'licensed',trial_period_days:null}};
const session={metadata:{billingQuoteId:introId},currency:'usd',amount_subtotal:134900,total_details:{amount_discount:35000}};

test('start and end window are exact Eastern time boundaries',()=>{
  assert.equal(new Date(start).toISOString(),'2026-12-28T05:00:00.000Z');
  assert.equal(new Date(end).toISOString(),'2027-02-15T05:00:00.000Z');
  assert.equal(introOfferWindowOpen(start-1),false);
  assert.equal(introOfferWindowOpen(start),true);
  assert.equal(introOfferWindowOpen(end-1),true);
  assert.equal(introOfferWindowOpen(end),false);
});
test('annual first charge $999 and standard renewal $1,349; before and after regular',()=>{
  assert.deepEqual(intro,{id:introId,billingPeriod:'annual',firstChargeCents:99900,renewalCents:134900,discountCents:35000});
  assert.equal(BLOOM_WEBSITE_INTRO_ANNUAL_DISCOUNT_CENTS,35000);
  assert.deepEqual(regular,{id:'standard-annual',billingPeriod:'annual',firstChargeCents:134900,renewalCents:134900,discountCents:0});
  assert.deepEqual(annual(end),regular);
  assert.deepEqual(annual(end-1),intro);
});
test('monthly remains $129 even during the promotion and test override',()=>{
  assert.deepEqual(quote({billingPeriod:'monthly',nowMs:start,isolatedTestOverride:true}),{
    id:'standard-monthly',billingPeriod:'monthly',firstChargeCents:12900,renewalCents:12900,discountCents:0});
});
test('prior entitlement, marker, and ambiguous legacy or canceled subscriptions disqualify',()=>{
  for (const billing of [
    {startedAt:new Date()}, {introOfferRedeemedAt:new Date()}, {introOfferUnavailableAt:new Date()},
    {subscriptionId:'sub_legacy'}, {status:'canceled'}, {status:'unpaid'}, {status:'paused'},
    {status:'past_due'}, {status:'trialing'}, {status:'active'}, {status:'other'},
    {status:'incomplete_expired',startedAt:new Date()},
  ]) {
    assert.equal(subscriptionHistoryBlocksIntro(billing),true);
    assert.deepEqual(annual(start,billing),regular);
    assert.deepEqual(annual(start,billing,true),regular);
  }
});
test('an unpaid incomplete or irreversibly expired initial attempt does not consume a first offer',()=>{
  for (const status of ['incomplete','incomplete_expired']) {
    const b={subscriptionId:'sub_unpaid',status};
    assert.equal(subscriptionHistoryBlocksIntro(b),false);
    assert.deepEqual(annual(start,b),intro);
  }
});
test('date override requires test key, development runtime, isolated database and explicit opt-in',()=>{
  const env={NODE_ENV:'development',STRIPE_SECRET_KEY:'sk_test_abc123',BLOOMWEBSITES_TEST_INTRO_OFFER:'true'};
  assert.equal(isLocalIntroOfferTest(true,env),true);
  for(const other of [
    {NODE_ENV:'production'},{VERCEL_ENV:'preview'},{STRIPE_SECRET_KEY:'sk_live_abc123'},
    {BLOOMWEBSITES_TEST_INTRO_OFFER:undefined},
  ]) assert.equal(isLocalIntroOfferTest(true,{...env,...other}),false);
  assert.equal(isLocalIntroOfferTest(false,env),false);
  assert.deepEqual(annual(start-1000,{},true),intro);
});
test('client must acknowledge both first charge and renewal; cannot select discount',()=>{
  const ack={expectedQuoteId:intro.id,expectedFirstChargeCents:99900,expectedRenewalCents:134900};
  assert.equal(checkoutQuoteAcknowledged(intro,ack),true);
  assert.equal(checkoutQuoteAcknowledged(regular,ack),false);
  for (const bad of [{},{...ack,expectedFirstChargeCents:1},{...ack,expectedRenewalCents:99900},{...ack,expectedQuoteId:'standard-annual'},{...ack,expectedFirstChargeCents:'99900'}]) {
    assert.equal(checkoutQuoteAcknowledged(intro,bad),false);
  }
});
test('only exact active one-year USD recurring base price may back the offer',()=>{
  assert.equal(checkoutPriceMatchesQuote(intro,price,true),true);
  for(const bad of [
    {unit_amount:99900},{currency:'cad'},{active:false},{livemode:false},{type:'one_time'},
    {billing_scheme:'tiered'},{recurring:null},{recurring:{...price.recurring,interval:'month'}},
    {recurring:{...price.recurring,interval_count:2}},{recurring:{...price.recurring,usage_type:'metered'}},
    {recurring:{...price.recurring,trial_period_days:14}},
  ]) assert.equal(checkoutPriceMatchesQuote(intro,{...price,...bad},true),false);
  const monthly=quote({billingPeriod:'monthly',nowMs:start});
  assert.equal(checkoutPriceMatchesQuote(monthly,{...price,unit_amount:12900,recurring:{...price.recurring,interval:'month'}},true),true);
});
test('coupon must be valid, exact $350 once, USD, correct mode and restricted to the annual price product',()=>{
  assert.equal(introCouponMatchesOffer(coupon,'prod_websites',true,expiry),true);
  for(const bad of [
    {valid:false},{livemode:false},{amount_off:34999},{currency:'cad'},{percent_off:25},
    {duration:'forever'},{duration:'repeating'},{applies_to:undefined},{applies_to:{products:[]}},
    {applies_to:{products:['prod_other']}},{applies_to:{products:['prod_websites','prod_other']}},
    {redeem_by:expiry-1},
  ]) assert.equal(Boolean(introCouponMatchesOffer({...coupon,...bad},'prod_websites',true,expiry)),false);
  assert.equal(introCouponMatchesOffer({...coupon,redeem_by:expiry},'prod_websites',true,expiry),true);
});
test('a mismatched or unverified Stripe amount or metadata is never eligible for link reuse',()=>{
  assert.equal(checkoutSessionMatchesQuote(intro,session),true);
  for(const bad of [
    {metadata:null},{metadata:{billingQuoteId:'standard-annual'}},{currency:'cad'},
    {amount_subtotal:99900},{amount_subtotal:null},{total_details:null},
    {total_details:{amount_discount:0}},{total_details:{amount_discount:35001}},
  ]) assert.equal(checkoutSessionMatchesQuote(intro,{...session,...bad}),false);
  assert.equal(checkoutSessionMatchesQuote(regular,session),false);
  assert.equal(checkoutSessionMatchesQuote(regular,{...session,metadata:{billingQuoteId:regular.id},total_details:{amount_discount:0}}),true);
});
test('eligibility and pending quote evidence participate in the durable CAS',()=>{
  const stamp=new Date();
  const filter=billingSnapshotFilter({startedAt:stamp,introOfferUnavailableAt:stamp,introOfferRedeemedAt:stamp,pendingCheckoutQuoteId:introId});
  for(const field of ['startedAt','introOfferUnavailableAt','introOfferRedeemedAt']) assert.equal(filter['billing.'+field],stamp);
  assert.equal(filter['billing.pendingCheckoutQuoteId'],introId);
  assert.deepEqual(billingSnapshotFilter({})['billing.introOfferUnavailableAt'],{$exists:false});
  assert.equal(clearPendingCheckout['billing.pendingCheckoutQuoteId'],'');
  assert.ok(!Object.hasOwn(clearPendingCheckout,'billing.introOfferRedeemedAt'));
});
test('route validates quote before Stripe claim and price/coupon before provider creation',()=>{
  const s=read('src/app/api/websites/billing/checkout/route.ts');
  assert.ok(s.indexOf('checkoutQuoteAcknowledged(quote, body)') < s.indexOf('const claim = await BloomWebsite.updateOne'));
  assert.ok(s.indexOf('checkoutPriceMatchesQuote(quote, price') < s.indexOf('stripe.checkout.sessions.create'));
  assert.ok(s.indexOf('introCouponMatchesOffer(coupon') < s.indexOf('stripe.checkout.sessions.create'));
  assert.match(s,/getQuote\(\)\.id !== quote\.id/);
  assert.match(s,/discounts: \[\{ coupon: couponId \}\]/);
  assert.match(s,/expires_at: introExpiresAt/);
  assert.match(s,/isLocalIntroOfferTest\(sandboxDatabaseReady\)/);
  assert.match(s,/pendingCheckoutQuoteId === quote\.id && checkoutSessionMatchesQuote\(quote, pending\)/);
  assert.match(s,/if \(!checkoutSessionMatchesQuote\(quote, checkout\)\)/);
  assert.match(s,/stripe\.checkout\.sessions\.expire\(checkout\.id\)/);
  assert.doesNotMatch(s,/body\?*\.couponId|body\?*\.discount/);
});
test('sync preserves eligibility history and records offer only for matching claimed activation',()=>{
  const s=read('src/lib/bloom-websites/billing/syncBloomWebsiteSubscription.ts');
  assert.match(s,/subscriptionHistoryBlocksIntro\(billing\)/);
  assert.match(s,/subscriptionHistoryBlocksIntro\(\{ subscriptionId: id, status: subscription\.status \}\)/);
  assert.match(s,/billing\.pendingCheckoutQuoteId === BLOOM_WEBSITE_INTRO_QUOTE_ID/);
  assert.match(s,/currentMetadata\.billingQuoteId === BLOOM_WEBSITE_INTRO_QUOTE_ID/);
  assert.match(s,/if \(hasAccess && !billing\.introOfferRedeemedAt/);
});
test('dashboard sends exact server price and discloses renewal and offer deadline',()=>{
  const s=read('src/components/websites/BloomWebsiteBillingCard.tsx');
  const page=read('src/app/dashboard/websites/launch/page.tsx');
  assert.match(page,/annualQuote=\{annualQuote\}/);
  assert.match(s,/expectedFirstChargeCents: selectedQuote\.firstChargeCents/);
  assert.match(s,/Renews at \{dollars\(annualQuote\.renewalCents\)\}\/year unless canceled/);
  assert.match(s,/February 14, 2027 \(Eastern time\)/);
  assert.match(s,/BILLING_QUOTE_CHANGED/);
});
