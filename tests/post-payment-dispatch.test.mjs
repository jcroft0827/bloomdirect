import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { POST_PAYMENT_TASKS, STALE_DISPATCH_MS, buildPostPaymentQueue, buildQueueWrite, buildDispatchClaim, buildDispatchFinish, buildStaleDispatchWrite, confirmedPlacementEmail } from '../src/lib/bloom-websites/orders/postPaymentDispatchPolicy.ts';

const now = new Date('2026-12-17T12:00:00Z');
const read = path => readFileSync(new URL('../'+path, import.meta.url),'utf8');
const finalizer = read('src/lib/bloom-websites/payments/finalizeBloomWebsitePayment.ts');
const worker = read('src/lib/bloom-websites/orders/dispatchBloomWebsitePaidOrder.ts');
const recovery = read('src/lib/bloom-websites/payments/runBloomWebsiteCommerceRecovery.ts');
const notification = read('src/lib/bloom-websites/orders/sendBloomWebsiteOrderNotifications.ts');
const pos = read('src/lib/bloom-websites/pos/tfpos/sendBloomWebsiteOrderToTfpos.ts');

test('each paid order gets three independent pending tasks, no prior claim',()=>{
 const queue = buildPostPaymentQueue(now);
 assert.deepEqual(queue.map(t=>t.key),POST_PAYMENT_TASKS);
 assert.ok(queue.every(t=>t.state==='pending' && t.claimId==='' && t.changedAt===now));
});
test('queue initialization is scoped to the canonical checkout and cannot replace any existing queue',()=>{
 const write=buildQueueWrite('order','attempt',now);
 assert.deepEqual(write.filter,{_id:'order',checkoutAttempt:'attempt',postPaymentDispatch:{$exists:false}});
 assert.equal(write.update.$set.postPaymentDispatch.length,3);
});
test('claim is an atomic match of the exact pending task; review and running are not replayable',()=>{
 const write=buildDispatchClaim('order','customer_email','claim1',now);
 assert.deepEqual(write.filter.postPaymentDispatch,{$elemMatch:{key:'customer_email',state:'pending'}});
 assert.equal(write.update.$set['postPaymentDispatch.$.state'],'running');
 assert.equal(write.update.$set['postPaymentDispatch.$.claimId'],'claim1');
});
test('late completion is only allowed for the same claim, including interrupted review',()=>{
 const write=buildDispatchFinish('order','tfpos','claim1',{state:'completed',code:'POS_UPLOADED'},now);
 assert.deepEqual(write.filter.postPaymentDispatch.$elemMatch,{key:'tfpos',claimId:'claim1',$or:[{state:'running'},{state:'review',code:'INTERRUPTED_DISPATCH'}]});
 assert.equal(write.update.$set['postPaymentDispatch.$.state'],'completed');
});
test('stale running claims go to review, never pending, and retain identity',()=>{
 const write=buildStaleDispatchWrite('florist_email',now);
 assert.deepEqual(write.filter.postPaymentDispatch.$elemMatch,{key:'florist_email',state:'running',changedAt:{$lte:new Date(now.getTime()-STALE_DISPATCH_MS)}});
 assert.equal(write.update.$set['postPaymentDispatch.$.state'],'review');
 assert.equal(write.update.$set['postPaymentDispatch.$.code'],'INTERRUPTED_DISPATCH');
 assert.equal('postPaymentDispatch.$.claimId' in write.update.$set,false);
});
test('only an actual persisted provider reference confirms the corresponding email',()=>{
 const events=[{kind:'customer_order_confirmation',resendId:''},{kind:'florist_new_order',resendId:'email_test'}];
 assert.equal(confirmedPlacementEmail(events,'customer_order_confirmation'),false);
 assert.equal(confirmedPlacementEmail(events,'florist_new_order'),true);
 assert.equal(confirmedPlacementEmail(null,'customer_order_confirmation'),false);
 assert.equal(confirmedPlacementEmail([{kind:'customer_order_confirmation',resendId:'  '}],'customer_order_confirmation'),false);
});
test('queue is persisted after financial and inventory commits but before the terminal attempt write',()=>{
 const tail=finalizer.slice(finalizer.indexOf('const order = await createOrderOnce(attempt)'));
 assert.ok(tail.indexOf('await commitCouponRedemption')<tail.indexOf('await queueBloomWebsitePaidOrder'));
 assert.ok(tail.indexOf('await bloomNativeTaxProvider.commit')<tail.indexOf('await queueBloomWebsitePaidOrder'));
 assert.ok(tail.indexOf('await commitBloomWebsiteInventory')<tail.indexOf('await queueBloomWebsitePaidOrder'));
 assert.ok(tail.indexOf('await queueBloomWebsitePaidOrder')<tail.indexOf('status: "order_committed"'));
 assert.ok(tail.indexOf('status: "order_committed"')<tail.indexOf('await dispatchBloomWebsitePaidOrder'));
});
test('recovery finds explicit pending orders without relying on an expiring checkout record',()=>{
 assert.match(worker,/find\(\{ "postPaymentDispatch\.state": "pending" \}\)/);
 assert.match(worker,/sort\(\{ placedAt: 1, _id: 1 \}\)/);
 assert.match(worker,/buildStaleDispatchWrite\(key, new Date\(\)\)/);
 assert.match(recovery,/await recoverBloomWebsitePaidOrderDispatches\(\)/);
 assert.match(recovery,/postPaymentDispatch,/);
 assert.match(read('src/models/BloomWebsiteOrder.ts'),/postPaymentDispatch: \{[\s\S]*?default: undefined,/);
});
test('only claimant invokes external deliver; unexpected provider failure becomes review',()=>{
 assert.ok(worker.indexOf('if (result.modifiedCount !== 1) continue;')<worker.indexOf('outcome = await deliver(orderId, key)'));
 assert.match(worker,/outcome = \{ state: "review", code: "DISPATCH_OUTCOME_UNCONFIRMED" \}/);
 assert.match(worker,/order.status === "canceled" \|\| order.payment\?\.status !== "paid"/);
});
test('placement email failure preserves claim; email without provider reference is not confirmed',()=>{
 assert.match(notification,/if \(kind !== "customer_order_confirmation" && kind !== "florist_new_order"\) \{[\s\S]*?\$pull:/);
 assert.match(notification,/Resend did not return a confirmed email reference/);
 assert.match(worker,/confirmedPlacementEmail\(saved\?\.communications\?\.events/);
});
test('automatic POS delivery avoids any prior attempt, including manual, and unknown skip is review',()=>{
 assert.match(pos,/trigger === "automatic" && previousAttemptExists/);
 assert.match(pos,/"attempts\.0": \{ \$exists: false \}/);
 assert.match(pos,/order: order\._id, "attempts\.0": \{ \$exists: true \}/);
 assert.match(worker,/result.reasonCode === "not_enabled"/);
 assert.match(worker,/state: "review", code: "POS_PRIOR_ATTEMPT_UNCONFIRMED"/);
});
