import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { OPERATION_VIEWS, OPERATION_PAGE_SIZE, OPERATION_MAX_PAGE, parseOperationView, parseOperationPage,
 PAYMENT_GRACE_MS, ATTENTION_AGE_MS, paymentAttentionFilter, deliveryAttentionFilter, taskNeedsAttention,
 operationSourceStages, buildOperationPipeline, safePaymentReference, safeDiagnosticCode } from '../src/lib/bloom-websites/operations/commerceOperationsPolicy.ts';
const now = new Date('2026-12-17T15:00:00Z');
const names = {attempts:'scratch_attempts'};
const read = p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');

test('category and page are allowlisted and bounded; user input never becomes a query',()=>{
 assert.equal(parseOperationView('delivery'),'delivery');
 assert.equal(parseOperationView(['delivery']),'payments');
 assert.equal(parseOperationView('$where'),'payments');
 assert.equal(parseOperationPage('2'),2);
 for(const input of ['-2','2.5','abc','1e3',['4'],undefined]) assert.equal(parseOperationPage(input),1);
 assert.equal(parseOperationPage('9999'),OPERATION_MAX_PAGE);
});
test('payment attention uses original payment age, a short grace and explicit TTL risk',()=>{
 const filter=paymentAttentionFilter(now);
 assert.equal(filter.$or[0].status,'payment_succeeded');
 assert.deepEqual(filter.$or[0].$expr.$lte,[{$ifNull:['$payment.paymentSucceededAt','$createdAt']},new Date(now.getTime()-PAYMENT_GRACE_MS)]);
 assert.deepEqual(filter.$or[1]['payment.providerPaymentId'],{$in:['',null]});
 assert.deepEqual(filter.$or[3].$expr.$lte,[{$ifNull:['$payment.paymentStartedAt','$createdAt']},new Date(now.getTime()-ATTENTION_AGE_MS)]);
 assert.equal(filter.$or[4].expiresAt.$type,'date');
 assert.ok(!JSON.stringify(filter).includes('updatedAt'));
});
test('delivery review is immediate; fresh waiting work and completed/skipped tasks are not exceptions',()=>{
 assert.equal(taskNeedsAttention({state:'review',changedAt:now},now),true);
 assert.equal(taskNeedsAttention({state:'pending',changedAt:now},now),false);
 const stale=new Date(now.getTime()-ATTENTION_AGE_MS);
 for(const state of ['pending','running']) assert.equal(taskNeedsAttention({state,changedAt:stale},now),true);
 for(const state of ['completed','skipped']) assert.equal(taskNeedsAttention({state,changedAt:stale},now),false);
 assert.deepEqual(deliveryAttentionFilter(now).postPaymentDispatch.$elemMatch.$or,[{state:'review'},{state:{$in:['pending','running']},changedAt:{$lte:stale}}]);
});
test('inventory includes orphaned active holds even if the expiry was extended; terminal holds excluded',()=>{
 const stages=operationSourceStages('inventory',now,names);
 assert.deepEqual(stages[0],{$match:{status:'active'}});
 assert.equal(stages[2].$lookup.from,names.attempts);
 assert.deepEqual(stages[3].$match.$or,[{expiresAt:{$lte:now}},{'linkedCheckout.0':{$exists:false}}]);
 assert.deepEqual(stages[2].$lookup.pipeline[0].$match.$expr.$and,[{$eq:['$_id','$$reference']},{$eq:['$shop','$$owner']},{$eq:['$website','$$site']}]);
});
test('coupon hold counts individual expired reservations, scoped to owner and website',()=>{
 const stages=operationSourceStages('coupons',now,names);
 assert.deepEqual(stages[2],{$unwind:'$reservations'});
 assert.deepEqual(stages[3],{$match:{'reservations.expiresAt':{$lte:now}}});
 assert.deepEqual(stages[4].$lookup.pipeline[0].$match.$expr.$and,[{$eq:['$attemptId','$$reference']},{$eq:['$shop','$$owner']},{$eq:['$website','$$site']}]);
});
test('all report pipelines use read-only stages, return totals and limit rows',()=>{
 for(const view of OPERATION_VIEWS){
  const pipeline=buildOperationPipeline(view,now,names,2);
  const facet=pipeline.at(-1).$facet;
  assert.deepEqual(facet.totals,[{$count:'count'}]);
  assert.deepEqual(facet.rows[1],{$skip:OPERATION_PAGE_SIZE});
  assert.deepEqual(facet.rows[2],{$limit:OPERATION_PAGE_SIZE});
  assert.ok(!JSON.stringify(pipeline).match(/"\$(?:out|merge|function|where)"/));
  assert.deepEqual(buildOperationPipeline(view,now,names,null).at(-1),{$count:'count'});
 }
});
test('report projections exclude sensitive snapshots and raw provider error messages',()=>{
 const payment=operationSourceStages('payments',now,names)[1].$project;
 assert.equal(payment['payment.providerPaymentId'],1);
 for(const path of ['checkoutSnapshot','requestFingerprint','idempotencyKey','payment','payment.recoveryKey','payment.idempotencyKey','payment.providerAccountId','lastError.message']) assert.equal(payment[path],undefined);
 const dispatch=operationSourceStages('delivery',now,names)[1].$project;
 for(const path of ['customer','recipient','communications','postPaymentDispatch','postPaymentDispatch.claimId','payment']) assert.equal(dispatch[path],undefined);
});
test('provider identifier and code formatting reject secrets, free text and unrecognized references',()=>{
 assert.equal(safePaymentReference('pi_ABC123'),'pi_ABC123');
 for(const value of ['pi_ABC_secret_123','sk_test_abc','acct_123',null,'stripe: pi_ABC']) assert.equal(safePaymentReference(value),'');
 assert.equal(safeDiagnosticCode('INTERRUPTED_DISPATCH'),'INTERRUPTED_DISPATCH');
 assert.equal(safeDiagnosticCode('error with client secret'),'');
});
test('admin page independently checks session, database role and tracked session before report reads',()=>{
 const page=read('src/app/admin/commerce-operations/page.tsx');
 assert.match(page,/export const dynamic = "force-dynamic"/);
 assert.match(page,/await getAdminSession\(\)/);
 assert.match(page,/Shop\.exists\(\{ _id: userId, role: "admin" \}\)/);
 assert.match(page,/ShopSession\.exists\(\{ shopId: userId, sessionId: session\.user\.sessionId, expiresAt: \{ \$gt: new Date\(\) \} \}\)/);
 const auth=page.indexOf('if (!authorized) redirect');
 const report=page.indexOf('readCommerceOperations(view, page).catch');
 const health=page.indexOf('readRecoveryJobHealth().catch');
 assert.ok(auth>=0 && report>auth && health>auth);
 assert.match(page,/Unavailable data does not mean there are no issues/);
});
test('admin report never invokes payment, resend or recovery mutations and uses bounded queries',()=>{
 const reader=read('src/lib/bloom-websites/operations/readCommerceOperations.ts');
 assert.match(reader,/\.aggregate\(stages as unknown as PipelineStage\[\]\)\.option\(\{ maxTimeMS: 8000 \}\)/);
 assert.doesNotMatch(reader,/\.(?:updateOne|updateMany|create|save|deleteOne|deleteMany|insertOne|findOneAndUpdate)\s*\(|runBloomWebsiteCommerceRecovery|finalizeBloomWebsitePayment|sendBloomWebsiteOrderToTfpos/);
 const nav=read('src/app/admin/components/AdminNavigation.tsx');
 assert.match(nav,/href: "\/admin\/commerce-operations"/);
});
