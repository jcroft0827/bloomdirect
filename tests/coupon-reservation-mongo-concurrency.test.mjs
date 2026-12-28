/**
 * Opt-in real MongoDB concurrency verification.
 * Uses the application schemas and shared atomic query builders, but ONLY
 * accesses uniquely named scratch collections in BloomCouponConcurrencyTest.
 * Never uses the application's normal database or sends a Stripe request.
 *
 * PowerShell (substitute .env if that is your local dev configuration file):
 * $env:BLOOM_RUN_COUPON_MONGO_TESTS = "1"
 * node --env-file=.env.local --experimental-strip-types --test tests/coupon-reservation-mongo-concurrency.test.mjs
 * Remove-Item Env:BLOOM_RUN_COUPON_MONGO_TESTS
 *
 * Alternatively explicitly set COUPON_TEST_MONGODB_URI to the DEVELOPMENT
 * cluster or a localhost test MongoDB. No credentials are logged.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import mongoose, { Types } from 'mongoose';
import CouponModel from '../src/models/BloomWebsiteCoupon.ts';
import AttemptModel from '../src/models/BloomWebsiteCheckoutAttempt.ts';
import OrderModel from '../src/models/BloomWebsiteOrder.ts';
import WebsiteModel from '../src/models/BloomWebsite.ts';
import { buildLaunchCommitFilter, domainEvidenceFilter, buildDomainOperationClaim, claimedDomainFilter, finishDomainOperation } from '../src/lib/bloom-websites/launchSafetyPolicy.ts';
import RecoveryRunModel from '../src/models/RecoveryJobRun.ts';
import { buildRunStart, buildRunFinish } from '../src/lib/bloom-websites/operations/recoveryJobHealthPolicy.ts';
import { buildQueueWrite, buildDispatchClaim, buildDispatchFinish, buildStaleDispatchWrite, STALE_DISPATCH_MS } from '../src/lib/bloom-websites/orders/postPaymentDispatchPolicy.ts';
import { buildOperationPipeline, ATTENTION_AGE_MS } from '../src/lib/bloom-websites/operations/commerceOperationsPolicy.ts';
import { captureCouponTerms, buildCouponReservationWrite, buildCouponEditFilter } from '../src/lib/bloom-websites/coupons/evaluateCoupon.ts';
import { buildCheckoutPaymentClaim } from '../src/lib/bloom-websites/payments/buildCheckoutPaymentClaim.ts';
import { buildRecoveredStripeReferenceWrite, legacyUnresolvedCheckoutFilter } from '../src/lib/bloom-websites/payments/paymentRecoveryPolicy.ts';
import { buildCouponPaymentSnapshot } from '../src/lib/bloom-websites/coupons/buildCouponPaymentSnapshot.ts';
import { billingSnapshotFilter, clearPendingCheckout } from '../src/lib/bloom-websites/billing/subscriptionActivationPolicy.ts';
import { bloomWebsiteCheckoutQuote, BLOOM_WEBSITE_INTRO_START_MS, BLOOM_WEBSITE_INTRO_QUOTE_ID } from '../src/lib/bloom-websites/billing/plans.ts';

const optedIn = process.env.BLOOM_RUN_COUPON_MONGO_TESTS === '1' || Boolean(process.env.COUPON_TEST_MONGODB_URI?.trim());
const uri = (process.env.COUPON_TEST_MONGODB_URI || process.env.MONGODB_URI || '').trim();
const DATABASE = 'BloomCouponConcurrencyTest';

test('real MongoDB: capacity, coupon edits, retries, recovery and same-attempt payment claim', {
  skip: !optedIn ? 'Explicit opt-in required; no database was touched.' : false, timeout: 90000,
}, async t => {
  // Deliberately fail closed before connecting to an unknown or production host.
  let url;
  try { url = new URL(uri); } catch { assert.fail('Set a valid development MongoDB URI locally.'); }
  const allowedHost = (url.protocol === 'mongodb+srv:' && url.hostname === 'cluster0.rmbl0eo.mongodb.net') ||
    (url.protocol === 'mongodb:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname));
  assert.ok(allowedHost, 'Only the approved development cluster or localhost may be used.');
  const token = randomUUID().replace(/-/g,'');
  const couponCollection = `coupon_races_${token}`;
  const attemptCollection = `attempt_races_${token}`;
  const orderCollection = `dispatch_races_${token}`;
  const connection = mongoose.createConnection(uri, {dbName:DATABASE, serverSelectionTimeoutMS:10000, autoIndex:false, autoCreate:false});
  const created = [];
  try {
    await connection.asPromise();
    assert.equal(connection.name,DATABASE);
    const Coupons=connection.model('CouponRace',CouponModel.schema,couponCollection);
    const Attempts=connection.model('AttemptRace',AttemptModel.schema,attemptCollection);
    const Orders=connection.model('DispatchRace',OrderModel.schema,orderCollection);
    for (const name of [couponCollection,attemptCollection,orderCollection]) {
      await connection.db.createCollection(name);
      created.push(name);
    }

    const scope={shop:new Types.ObjectId(),website:new Types.ObjectId()};
    async function coupon(overrides={}) {
      return (await Coupons.create({...scope,code:'TESTONLY',discountType:'percentage',amount:1000,minimumMerchandiseCents:0,startsAt:null,expiresAt:null,usageLimit:1,redemptionCount:0,isActive:true,...overrides})).toObject();
    }
    const scopeFor=c=>({_id:c._id,...scope});
    async function reserve(c, attemptId, overrides={}) {
      const now=new Date();
      const write=buildCouponReservationWrite({terms:captureCouponTerms(c),attemptId,merchandiseSubtotalCents:10000,expectedDiscountCents:1000,holdUntil:new Date(now.getTime()+600000),now,...overrides});
      if (!write) return 'unavailable';
      const matching={...scopeFor(c), reservations:{$elemMatch:{attemptId,termsKey:write.termsKey}}};
      if (await Coupons.exists(matching)) return 'already_reserved';
      const result=await Coupons.updateOne({...scopeFor(c),...write.filter},write.update);
      return result.modifiedCount===1?'reserved':await Coupons.exists(matching)?'already_reserved':'unavailable';
    }
    async function updateTerms(c, changes) {
      const previous=captureCouponTerms(c), next=captureCouponTerms({...c,...changes});
      return Coupons.findOneAndUpdate({...scopeFor(c),...buildCouponEditFilter(previous,next)},{$set:changes},{new:true,runValidators:true});
    }
    async function commit(c, attemptId) {
      const updated=await Coupons.updateOne({...scopeFor(c),'reservations.attemptId':attemptId,redeemedAttemptIds:{$ne:attemptId}},{$pull:{reservations:{attemptId}},$addToSet:{redeemedAttemptIds:attemptId},$inc:{redemptionCount:1}});
      if (updated.modifiedCount) return 'committed';
      if (await Coupons.exists({...scopeFor(c),redeemedAttemptIds:attemptId})) return 'already_committed';
      throw new Error('Missing reservation');
    }
    async function release(c, attemptId) {
      return (await Coupons.updateOne({...scopeFor(c),'reservations.attemptId':attemptId},{$pull:{reservations:{attemptId}}})).modifiedCount===1;
    }

    await t.test('last slot; repeated commit and release; tenant isolation',async()=>{
      // Both date expressions are exercised on the real model/query caster.
      const c=await coupon({startsAt:new Date(Date.now()-3600000),expiresAt:new Date(Date.now()+3600000)});
      const ids=['checkout_aaaaaaaa','checkout_bbbbbbbb'];
      const outcome=await Promise.all(ids.map(id=>reserve(c,id)));
      assert.equal(outcome.filter(x=>x==='reserved').length,1);
      assert.equal(outcome.filter(x=>x==='unavailable').length,1);
      const winner=ids[outcome.indexOf('reserved')], loser=ids[outcome.indexOf('unavailable')];
      assert.equal(await reserve(c,winner),'already_reserved');
      assert.equal(await reserve(c,loser),'unavailable');
      assert.equal((await Coupons.updateOne({_id:c._id,shop:new Types.ObjectId(),'reservations.attemptId':winner},{$pull:{reservations:{attemptId:winner}}})).modifiedCount,0);
      assert.equal(await commit(c,winner),'committed');
      assert.ok((await Promise.all(Array.from({length:8},()=>commit(c,winner)))).every(x=>x==='already_committed'));
      const doc=await Coupons.findById(c._id).lean();
      assert.equal(doc.redemptionCount,1);
      assert.equal(doc.reservations.length,0);
      assert.deepEqual(doc.redeemedAttemptIds,[winner]);
      assert.equal(await reserve(c,loser),'unavailable');
      assert.equal(await updateTerms(doc,{amount:2000}),null);
      const c2=await coupon();
      assert.equal(await reserve(c2,'checkout_cccccccc'),'reserved');
      assert.equal(await release(c2,'checkout_cccccccc'),true);
      assert.equal(await release(c2,'checkout_cccccccc'),false);
      assert.equal(await reserve(c2,'checkout_dddddddd'),'reserved');
    });

    await t.test('edit first, reserve first, and concurrent edit/reserve cannot admit stale terms',async()=>{
      const edited=await coupon();
      assert.ok(await updateTerms(edited,{amount:2000}));
      assert.equal(await reserve(edited,'checkout_staletest'),'unavailable');
      const held=await coupon();
      assert.equal(await reserve(held,'checkout_holdtest'),'reserved');
      for (const change of [{amount:2000},{minimumMerchandiseCents:5000},{usageLimit:2},{expiresAt:new Date()}]) assert.equal(await updateTerms(held,change),null);
      // Status-only update deliberately permits a pause without modifying the hold.
      assert.ok(await Coupons.findOneAndUpdate(scopeFor(held),{$set:{isActive:false}},{new:true}));
      assert.equal(await reserve(held,'checkout_newafterpause'),'unavailable');
      assert.equal(await commit(held,'checkout_holdtest'),'committed');
      for (let i=0;i<6;i++) {
        const c=await coupon();
        const [editResult,reserveResult]=await Promise.all([updateTerms(c,{amount:2000}),reserve(c,'checkout_editrace')]);
        assert.equal(Boolean(editResult),reserveResult==='unavailable');
        const after=await Coupons.findById(c._id).lean();
        if(editResult){assert.equal(after.amount,2000);assert.equal(after.reservations.length,0);}
        else{assert.equal(after.amount,1000);assert.equal(after.reservations.length,1);}
      }
    });

    await t.test('two competing preparations cannot mix tax, tip, coupon or checkout snapshots',async()=>{
      const reservationId=new Types.ObjectId();
      const attempt=await Attempts.create({...scope,attemptId:'checkout_claimrace',idempotencyKey:'claim-race',requestFingerprint:'a'.repeat(64),previewSlug:'scratch-only',status:'validated',inventory:{status:'reserved',reservation:reservationId}});
      function claim(index) {
        const discount=index===0?1000:2000, tip=index===0?500:1000, taxAmount=index===0?720:640, total=10000-discount+tip+taxAmount;
        const couponSnapshot=buildCouponPaymentSnapshot({couponId:String(new Types.ObjectId()),code:index===0?'SAVE10':'SAVE20',checkoutAttemptId:attempt.attemptId,merchandiseSubtotalCents:10000,merchandiseDiscountCents:discount,fulfillmentFeeCents:0,tipCents:tip,taxAmountCents:taxAmount,chargedTotalCents:total});
        const tax={calculation:{provider:'bloom_native',providerCalculationId:`calc-${index}`,taxableSubtotalCents:10000-discount},inputFingerprint:String(index).repeat(64),tipCents:tip,taxAmountCents:taxAmount,finalTotalCents:total};
        return buildCheckoutPaymentClaim({attemptId:String(attempt._id),reservationId:String(reservationId),tax,checkoutSnapshot:{marker:index,totals:{subtotalCents:10000}},couponSnapshot,provider:'stripe',providerAccountId:'acct_TEST123',paymentMode:'sandbox',recoveryKey:'12345678-1234-1234-1234-123456789abc',merchantConnectionId:String(new Types.ObjectId()),paymentIdempotencyKey:'claim-payment',paymentStartedAt:new Date()});
      }
      const claims=[claim(0),claim(1)];
      const results=await Promise.all(claims.map(c=>Attempts.findOneAndUpdate(c.filter,c.update,{new:true})));
      const winners=results.map(Boolean);
      assert.equal(winners.filter(Boolean).length,1);
      const winner=winners.indexOf(true), expected=claims[winner].update.$set;
      const saved=await Attempts.findById(attempt._id).lean();
      assert.equal(saved.status,'payment_processing');
      assert.equal(saved.checkoutSnapshot.marker,winner);
      assert.deepEqual(saved.couponSnapshot,expected.couponSnapshot);
      assert.equal(saved.tax.inputFingerprint,expected['tax.inputFingerprint']);
      assert.equal(saved.payment.amountCents,saved.tax.finalTotalCents);
      assert.equal(saved.payment.amountCents,saved.couponSnapshot.chargedTotalCents);
      assert.equal(saved.tip.amountCents,saved.couponSnapshot.tipCents);
      assert.equal(saved.tax.taxAmountCents,saved.couponSnapshot.taxAmountCents);
      assert.equal(await Attempts.findOneAndUpdate(claims[1-winner].filter,claims[1-winner].update,{new:true}),null);
      // Recovery closed the attempt or released its inventory: no payment claim allowed.
      await Attempts.updateOne({_id:attempt._id},{$set:{status:'validated','inventory.status':'released'}});
      assert.equal(await Attempts.findOneAndUpdate(claims[winner].filter,claims[winner].update,{new:true}),null);
    });

    await t.test('unresolved checkout retention and lost Stripe reference attachment use atomic model writes',async()=>{
      const recoveryKey='12345678-1234-1234-1234-123456789abc';
      const identity={attemptId:'checkout_ref_race',websiteId:String(scope.website),shopId:String(scope.shop),accountId:'acct_TEST123',mode:'sandbox',recoveryKey,amountCents:5900};
      const attempt=await Attempts.create({...scope,attemptId:identity.attemptId,idempotencyKey:'ref-race',requestFingerprint:'b'.repeat(64),previewSlug:'scratch-only',
        status:'payment_processing',expiresAt:new Date(Date.now()+3600000),
        payment:{provider:'stripe',providerAccountId:identity.accountId,mode:identity.mode,recoveryKey,amountCents:5900},
        tax:{finalTotalCents:5900}});
      const terminal=await Attempts.create({...scope,attemptId:'checkout_terminal',idempotencyKey:'terminal',requestFingerprint:'c'.repeat(64),previewSlug:'scratch-only',status:'order_committed',expiresAt:new Date(Date.now()+3600000)});
      await Attempts.updateMany(legacyUnresolvedCheckoutFilter(),{$set:{expiresAt:null}});
      assert.equal((await Attempts.findById(attempt._id).lean()).expiresAt,null);
      assert.ok((await Attempts.findById(terminal._id).lean()).expiresAt instanceof Date);
      const candidate={id:'pi_TEST123',accountId:identity.accountId,livemode:false,amountCents:5900,currency:'usd',status:'requires_payment_method',
        metadata:{bloomAttemptId:identity.attemptId,bloomWebsiteId:identity.websiteId,bloomShopId:identity.shopId,bloomRecoveryKey:recoveryKey}};
      const write=buildRecoveredStripeReferenceWrite(identity,candidate);
      const competing=buildRecoveredStripeReferenceWrite(identity,{...candidate,id:'pi_OTHER'});
      const results=await Promise.all([write,competing].map(w=>Attempts.updateOne({_id:attempt._id,...w.filter},w.update)));
      assert.equal(results.filter(r=>r.modifiedCount===1).length,1);
      const saved=await Attempts.findById(attempt._id).lean();
      assert.equal(saved.payment.providerPaymentId,results[0].modifiedCount===1?'pi_TEST123':'pi_OTHER');
      assert.equal(saved.expiresAt,null);
      assert.equal((await Attempts.updateOne({_id:attempt._id,...write.filter},write.update)).modifiedCount,0);
    });
    await t.test('paid-order dispatch queue and claims are atomic on the actual order model',async()=>{
      const orderId=new Types.ObjectId(), legacyId=new Types.ObjectId(), attemptId=new Types.ObjectId();
      const now=new Date();
      // Minimal raw fixtures intentionally avoid creating real commerce orders.
      await Orders.collection.insertMany([{_id:orderId,checkoutAttempt:attemptId},{_id:legacyId,checkoutAttempt:new Types.ObjectId()}]);
      const create=buildQueueWrite(String(orderId),String(attemptId),now);
      const queued=await Promise.all([Orders.updateOne(create.filter,create.update),Orders.updateOne(create.filter,create.update)]);
      assert.equal(queued.filter(r=>r.modifiedCount===1).length,1);
      const claim=token=>buildDispatchClaim(String(orderId),'customer_email',token,now);
      const claims=await Promise.all(['a','b'].map(token=>{const w=claim(token);return Orders.updateOne(w.filter,w.update);}));
      assert.equal(claims.filter(r=>r.modifiedCount===1).length,1);
      const winner=claims[0].modifiedCount===1?'a':'b';
      const stale=buildStaleDispatchWrite('customer_email',new Date(now.getTime()+STALE_DISPATCH_MS+1));
      assert.equal((await Orders.updateMany(stale.filter,stale.update)).modifiedCount,1);
      const replay=claim('replay');
      assert.equal((await Orders.updateOne(replay.filter,replay.update)).modifiedCount,0);
      const wrong=buildDispatchFinish(String(orderId),'customer_email','wrong',{state:'completed',code:'EMAIL_ACCEPTED'},now);
      assert.equal((await Orders.updateOne(wrong.filter,wrong.update)).modifiedCount,0);
      const finish=buildDispatchFinish(String(orderId),'customer_email',winner,{state:'completed',code:'EMAIL_ACCEPTED'},now);
      assert.equal((await Orders.updateOne(finish.filter,finish.update)).modifiedCount,1);
      const saved=await Orders.findById(orderId).lean();
      assert.deepEqual(saved.postPaymentDispatch.map(t=>t.state),['completed','pending','pending']);
      assert.equal((await Orders.updateOne(create.filter,create.update)).modifiedCount,0);
      assert.equal((await Orders.findById(legacyId).lean()).postPaymentDispatch,undefined);
    });
    await t.test('operations report finds scoped review records without changing scratch data',async()=>{
      const names={payments:'ops_payments_'+token,delivery:'ops_delivery_'+token,inventory:'ops_inventory_'+token,coupons:'ops_coupons_'+token};
      for(const name of Object.values(names)){await connection.db.createCollection(name);created.push(name);}
      const payments=connection.db.collection(names.payments), delivery=connection.db.collection(names.delivery);
      const inventory=connection.db.collection(names.inventory), coupons=connection.db.collection(names.coupons);
      const now=new Date(), stale=new Date(now.getTime()-ATTENTION_AGE_MS-1000), future=new Date(now.getTime()+3600000);
      const a=new Types.ObjectId(), b=new Types.ObjectId(), otherShop=new Types.ObjectId();
      await payments.insertMany([
        {_id:a,...scope,attemptId:'ops_missing',status:'payment_processing',createdAt:stale,payment:{providerPaymentId:'',paymentStartedAt:stale,recoveryKey:'never_return_this'}},
        {_id:b,...scope,attemptId:'ops_fresh',status:'payment_processing',createdAt:now,payment:{providerPaymentId:'pi_TEST123',paymentStartedAt:now}},
        {...scope,attemptId:'ops_paid',status:'payment_succeeded',createdAt:stale,payment:{providerPaymentId:'pi_PAID',paymentSucceededAt:stale}},
        {...scope,attemptId:'ops_closed',status:'order_committed',createdAt:stale,payment:{providerPaymentId:'pi_CLOSED'}},
        {shop:otherShop,website:scope.website,attemptId:'ops_wrong_owner',status:'order_committed'},
      ]);
      await delivery.insertMany([
        {...scope,orderNumber:'ops_review',placedAt:stale,postPaymentDispatch:[{key:'tfpos',state:'review',changedAt:now,claimId:'never_return_this'}]},
        {...scope,orderNumber:'ops_wait',placedAt:stale,postPaymentDispatch:[{key:'customer_email',state:'pending',changedAt:stale}]},
        {...scope,orderNumber:'ops_fresh',placedAt:now,postPaymentDispatch:[{key:'florist_email',state:'running',changedAt:now}]},
        {...scope,orderNumber:'ops_legacy',placedAt:stale},
      ]);
      await inventory.insertMany([
        {...scope,attemptId:'ops_missing',checkoutAttempt:a,status:'active',reservedAt:stale,expiresAt:stale},
        {...scope,attemptId:'ops_fresh',checkoutAttempt:b,status:'active',reservedAt:now,expiresAt:future},
        {...scope,attemptId:'ops_orphan',checkoutAttempt:new Types.ObjectId(),status:'active',reservedAt:stale,expiresAt:future},
        {...scope,attemptId:'ops_released',checkoutAttempt:new Types.ObjectId(),status:'released',reservedAt:stale,expiresAt:stale},
      ]);
      await coupons.insertOne({...scope,reservations:[
        {attemptId:'ops_missing',expiresAt:stale,termsKey:'never_return_this'},
        {attemptId:'ops_wrong_owner',expiresAt:stale},
        {attemptId:'ops_fresh',expiresAt:future},
      ]});
      const collections={attempts:names.payments};
      const result={};
      for(const key of Object.keys(names)){
        const [facet]=await connection.db.collection(names[key]).aggregate(buildOperationPipeline(key,now,collections,1)).toArray();
        result[key]=facet;
        assert.equal(facet.totals[0].count,2);
        assert.equal(facet.rows.length,2);
        assert.equal(JSON.stringify(facet).includes('never_return_this'),false);
        assert.equal((await connection.db.collection(names[key]).aggregate(buildOperationPipeline(key,now,collections,null)).toArray())[0].count,2);
      }
      assert.equal(result.inventory.rows.find(row=>row.attemptId==='ops_orphan').linkedCheckout.length,0);
      assert.equal(result.coupons.rows.find(row=>row.reservations.attemptId==='ops_wrong_owner').linkedCheckout.length,0);
      assert.equal(await inventory.countDocuments({status:'active'}),3);
      assert.equal((await delivery.findOne({orderNumber:'ops_review'})).postPaymentDispatch[0].state,'review');
    });
    await t.test('recovery run telemetry preserves independent invocations and a terminal outcome',async()=>{
      const collection='recovery_runs_'+token;
      await connection.db.createCollection(collection);created.push(collection);
      const Runs=connection.model('RecoveryRunRace',RecoveryRunModel.schema,collection);
      const older=String(new Types.ObjectId()), newer=String(new Types.ObjectId()), now=new Date();
      for(const [id,at] of [[older,new Date(now.getTime()-1000)],[newer,now]]){
        const w=buildRunStart(id,'commerce_recovery',at);
        assert.equal((await Runs.updateOne(w.filter,w.update,{upsert:true,runValidators:true})).upsertedCount,1);
      }
      const newerFinish=buildRunFinish(newer,'commerce_recovery',new Date(now.getTime()+1000),{status:'completed',code:'',metrics:[{key:'paymentChecks',value:1},{key:'privatePayload',value:9}]});
      assert.equal((await Runs.updateOne(newerFinish.filter,newerFinish.update,{runValidators:true})).modifiedCount,1);
      const oldFinish=buildRunFinish(older,'commerce_recovery',new Date(now.getTime()+2000),{status:'attention',code:'',metrics:[]});
      assert.equal((await Runs.updateOne(oldFinish.filter,oldFinish.update,{runValidators:true})).modifiedCount,1);
      const competing=buildRunFinish(newer,'commerce_recovery',new Date(now.getTime()+3000),{status:'failed',code:'RUN_FAILED',metrics:[]});
      assert.equal((await Runs.updateOne(competing.filter,competing.update,{runValidators:true})).modifiedCount,0);
      const saved=await Runs.find({job:'commerce_recovery'}).sort({startedAt:-1,_id:-1}).lean();
      assert.equal(String(saved[0]._id),newer);
      assert.equal(saved[0].status,'completed');
      assert.deepEqual(saved[0].metrics,[{key:'paymentChecks',value:1}]);
      assert.equal(saved[1].status,'attention');
      const pending=String(new Types.ObjectId()), w=buildRunStart(pending,'webhook_retry',now);
      await Runs.updateOne(w.filter,w.update,{upsert:true,runValidators:true});
      const wrong=buildRunFinish(pending,'commerce_recovery',now,{status:'completed',code:'',metrics:[]});
      assert.equal((await Runs.updateOne(wrong.filter,wrong.update,{runValidators:true})).modifiedCount,0);
      assert.equal((await Runs.findById(pending).lean()).status,'running');
    });
    await t.test('actual website model refuses stale domain, routing, billing and lifecycle publication writes',async()=>{
      const collection='launch_races_'+token;
      await connection.db.createCollection(collection);created.push(collection);
      const Websites=connection.model('LaunchRace',WebsiteModel.schema,collection);
      const websiteId=new Types.ObjectId(), now=new Date();
      const fields={_id:websiteId,shop:scope.shop,customDomain:'scratch.example.com',domainVerificationToken:'old-proof',domainVerified:true,domainRoutingReady:true,domainRoutingVerifiedAt:now,status:'preview',publishedAt:null,paymentSettings:{enabled:true,provider:'stripe'},billing:{status:'active'}};
      await Websites.collection.insertOne(fields);
      const input={websiteId:String(websiteId),shopId:String(scope.shop),action:'publish',publishedAt:null,customDomain:fields.customDomain,verificationToken:fields.domainVerificationToken,routingVerifiedAt:now};
      const filter=buildLaunchCommitFilter(input), live={$set:{status:'live',publishedAt:now}};
      for(const change of [
        {customDomain:'new.example.com'},
        {domainVerificationToken:'new-proof'},
        {domainVerified:false},
        {domainRoutingReady:false},
        {domainRoutingVerifiedAt:new Date(now.getTime()+1000)},
        {'paymentSettings.provider':'fiserv'},
        {'paymentSettings.enabled':false},
        {'billing.status':'canceled'},
        {status:'paused'},
      ]){
        await Websites.updateOne({_id:websiteId},{$set:change});
        assert.equal((await Websites.updateOne(filter,live)).matchedCount,0);
        await Websites.collection.replaceOne({_id:websiteId},fields);
      }
      const evidence=domainEvidenceFilter(input);
      await Websites.updateOne({_id:websiteId},{$set:{customDomain:'new.example.com',domainVerificationToken:'new-proof',domainVerified:false}});
      assert.equal((await Websites.updateOne(evidence,{$set:{domainVerified:true}})).matchedCount,0);
      await Websites.collection.replaceOne({_id:websiteId},fields);
      assert.equal((await Websites.updateOne(filter,live)).modifiedCount,1);
      assert.equal((await Websites.updateOne(filter,live)).matchedCount,0);
      assert.equal(buildLaunchCommitFilter({...input,action:'resume',publishedAt:null}),null);
    });
    await t.test('domain claim serializes publish, detach and attach; stale completion cannot release a newer claim',async()=>{
      const collection='domain_races_'+token;
      await connection.db.createCollection(collection);created.push(collection);
      const Websites=connection.model('DomainRace',WebsiteModel.schema,collection);
      await Websites.collection.createIndex({customDomain:1},{unique:true,partialFilterExpression:{customDomain:{$type:'string',$gt:''}}});
      const websiteId=new Types.ObjectId(), otherId=new Types.ObjectId(), now=new Date();
      const fields={_id:websiteId,shop:scope.shop,customDomain:'original.example.com',domainVerificationToken:'proof',domainVerified:true,domainRoutingReady:true,domainRoutingVerifiedAt:now,status:'preview',publishedAt:null,paymentSettings:{enabled:true,provider:'stripe'},billing:{status:'active'}};
      const other={_id:otherId,shop:new Types.ObjectId(),customDomain:'',domainVerificationToken:'',status:'preview'};
      await Websites.collection.insertMany([fields,other]);
      const snap={websiteId:String(websiteId),shopId:String(scope.shop),customDomain:fields.customDomain,verificationToken:'proof',revision:null};
      const publish=buildLaunchCommitFilter({...snap,action:'publish',publishedAt:null,routingVerifiedAt:now});
      const live={$set:{status:'live',publishedAt:now}};
      const detach=buildDomainOperationClaim(snap,'detach','remove',now);
      const attach=buildDomainOperationClaim(snap,'attach','attach',now);
      const [publishing,removing]=await Promise.all([Websites.updateOne(publish,live),Websites.updateOne(detach.filter,detach.update)]);
      assert.equal(publishing.matchedCount+removing.matchedCount,1);
      // Force the detach-first ordering and verify all opposing writes fail.
      await Websites.collection.replaceOne({_id:websiteId},fields);
      assert.equal((await Websites.updateOne(detach.filter,detach.update)).matchedCount,1);
      assert.equal((await Websites.updateOne(publish,live)).matchedCount,0);
      assert.equal((await Websites.updateOne(attach.filter,attach.update)).matchedCount,0);
      assert.equal((await Websites.updateOne(domainEvidenceFilter(snap),{$set:{domainRoutingReady:true}})).matchedCount,0);
      await assert.rejects(Websites.updateOne({_id:otherId},{$set:{customDomain:fields.customDomain}}),e=>e.code===11000);
      // A successful provider detach can now change the hostname atomically.
      const owned=claimedDomainFilter(snap,'detach');
      assert.equal((await Websites.updateOne(owned,finishDomainOperation({customDomain:'replacement.example.com',domainVerificationToken:'new-proof',domainVerified:false}))).matchedCount,1);
      assert.equal((await Websites.updateOne(owned,finishDomainOperation())).matchedCount,0);
      assert.equal((await Websites.updateOne({_id:otherId},{$set:{customDomain:fields.customDomain}})).matchedCount,1);
      // Same hostname/proof after an attach still has a new revision.
      await Websites.collection.updateOne({_id:otherId},{$set:{customDomain:''}});
      await Websites.collection.replaceOne({_id:websiteId},fields);
      assert.equal((await Websites.updateOne(attach.filter,attach.update)).matchedCount,1);
      assert.equal((await Websites.updateOne(detach.filter,detach.update)).matchedCount,0);
      assert.equal((await Websites.updateOne(claimedDomainFilter(snap,'attach'),finishDomainOperation({domainRoutingReady:true,domainRoutingVerifiedAt:now}))).matchedCount,1);
      assert.equal((await Websites.updateOne(publish,live)).matchedCount,0);
      assert.equal((await Websites.updateOne(domainEvidenceFilter(snap),{$set:{domainRoutingReady:false}})).matchedCount,0);
      const fresh={...snap,revision:'attach'};
      const nextClaim=buildDomainOperationClaim(fresh,'next','replace',now);
      assert.equal((await Websites.updateOne(nextClaim.filter,nextClaim.update)).matchedCount,1);
      assert.equal((await Websites.updateOne(claimedDomainFilter(snap,'attach'),finishDomainOperation())).matchedCount,0);
      assert.equal((await Websites.findById(websiteId).lean()).domainOperationId,'next');
    });
    await t.test('subscription checkout claim and stale sync use atomic compare-and-set', async () => {
      const collection='subscription_races_'+token;
      await connection.db.createCollection(collection); created.push(collection);
      const Websites=connection.model('SubscriptionRace',WebsiteModel.schema,collection);
      const _id=new Types.ObjectId(), shop=new Types.ObjectId();
      // Insert a legacy document with none of the newly introduced fields.
      await Websites.collection.insertOne({_id,shop,status:'preview',billing:{customerId:'cus_test',subscriptionId:'',status:''}});
      const scope={_id,shop};
      const old=await Websites.findOne(scope).lean();
      const claim=attempt=>Websites.updateOne({...scope,...billingSnapshotFilter(old.billing)},{$set:{
        'billing.pendingCheckoutId':attempt,'billing.pendingCheckoutSessionId':'',
        'billing.pendingCheckoutPeriod':'annual','billing.pendingCheckoutAt':new Date(),
        'billing.pendingCheckoutQuoteId':BLOOM_WEBSITE_INTRO_QUOTE_ID,
      }});
      const results=await Promise.all(Array.from({length:12},(_,i)=>claim('attempt_'+i)));
      assert.equal(results.reduce((sum,r)=>sum+r.matchedCount,0),1);
      const claimed=await Websites.findOne(scope).lean();
      assert.ok(claimed.billing.pendingCheckoutId);
      const winner=claimed.billing.pendingCheckoutId;
      assert.equal((await Websites.updateOne({...scope,'billing.pendingCheckoutId':winner},{$set:{'billing.pendingCheckoutSessionId':'cs_test'}})).matchedCount,1);
      // A sync snapshot captured before the session reference was saved cannot overwrite it.
      assert.equal((await Websites.updateOne({...scope,...billingSnapshotFilter(claimed.billing)},{$set:{'billing.status':'active'}})).matchedCount,0);
      const latest=await Websites.findOne(scope).lean();
      const paidAt=new Date();
      const sync=await Websites.updateOne({...scope,...billingSnapshotFilter(latest.billing)},{$set:{
        'billing.subscriptionId':'sub_test','billing.status':'active','billing.syncRevision':'rev_1',
        'billing.startedAt':paidAt,'billing.introOfferRedeemedAt':paidAt,
        'billing.introOfferUnavailableAt':paidAt,'billing.introOfferSubscriptionId':'sub_test',...clearPendingCheckout,
      }});
      assert.equal(sync.matchedCount,1);
      assert.equal((await Websites.updateOne({...scope,...billingSnapshotFilter(latest.billing)},{$set:{'billing.status':'canceled'}})).matchedCount,0);
      const final=await Websites.findOne(scope).lean();
      assert.equal(final.billing.status,'active');
      assert.equal(final.billing.subscriptionId,'sub_test');
      assert.equal(final.billing.pendingCheckoutId,'');
      assert.equal(final.billing.pendingCheckoutQuoteId,'');
      assert.ok(final.billing.introOfferRedeemedAt);
      assert.equal(final.billing.introOfferSubscriptionId,'sub_test');
      // Cancellation and another incomplete-expired attempt cannot restore the offer.
      await Websites.updateOne(scope,{$set:{'billing.status':'canceled','billing.syncRevision':'rev_2'}});
      const canceled=await Websites.findOne(scope).lean();
      assert.equal(bloomWebsiteCheckoutQuote({billingPeriod:'annual',billing:canceled.billing,nowMs:BLOOM_WEBSITE_INTRO_START_MS}).firstChargeCents,134900);
      await Websites.updateOne(scope,{$set:{'billing.status':'incomplete_expired','billing.subscriptionId':'sub_replacement','billing.syncRevision':'rev_3'}});
      const expired=await Websites.findOne(scope).lean();
      assert.equal(bloomWebsiteCheckoutQuote({billingPeriod:'annual',billing:expired.billing,nowMs:BLOOM_WEBSITE_INTRO_START_MS}).firstChargeCents,134900);
      assert.equal((await Websites.updateOne({...scope,...billingSnapshotFilter(old.billing)},{$set:{'billing.pendingCheckoutId':'stale_discount'}})).matchedCount,0);
    });
  } finally {
    try {
      for (const name of created) await connection.db.collection(name).drop();
    } finally { await connection.close(); }
  }
});
