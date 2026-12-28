import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  RECOVERY_JOBS, RECOVERY_JOB_PATHS, RUN_RETENTION_SECONDS, INTERRUPTED_RUN_MS, METRIC_KEYS,
  sanitizeRecoveryMetrics, summarizeCommerceRun, summarizeWebhookRun, buildRunStart, buildRunFinish,
  executeMonitoredRecovery, recoverySchedule, observedRunHealth,
} from '../src/lib/bloom-websites/operations/recoveryJobHealthPolicy.ts';
const read = path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const now=new Date('2026-12-17T16:00:00Z');
const earlier=ms=>new Date(now.getTime()-ms);
const summaries=()=>{
 const normal={success:true, detail:[{payments:{results:[{completed:true},{completed:false,code:'PAYMENT_NOT_SUCCEEDED'},{completed:false,code:'PAYMENT_FAILED'},{completed:false,code:'PAYMENT_CANCELED'}]}}],
   payments:{checked:4,completed:1,retryableFailures:1},missingReferences:{checked:0,recovered:0},
   inventory:{checked:0,released:0,heldForReview:0,errors:0},
   postPaymentDispatch:{checked:0,completed:0,review:0,interrupted:0,ordersRequiringReview:0}};
 const webhook={success:true,counts:{selected:3,claimed:2,delivered:1,failed:0,skippedInactive:1,requeuedStale:0,dueRemaining:0}};
 return {normal,webhook};
};
test('monitoring stores allowlisted nonnegative counters only, not provider material',()=>{
 assert.deepEqual(sanitizeRecoveryMetrics([{key:'paymentChecks',value:2,secret:'not persisted'},{key:'rawResult',value:1},{key:'inventoryErrors',value:-1},{key:'webhooksDelivered',value:'2'}]),[{key:'paymentChecks',value:2}]);
});
test('ordinary card failure, cancellation and waiting are not commerce job exceptions',()=>{
 const result=summarizeCommerceRun(summaries().normal);
 assert.equal(result.status,'completed');
 assert.equal(result.metrics.length,15);
 assert.equal(result.metrics.find(x=>x.key==='paymentExceptions').value,0);
});
test('commerce results distinguish unexpected failures and held/unresolved work from clean completion',()=>{
 const {normal}=summaries();
 normal.detail[0].payments.results.push({completed:false,code:'PAYMENT_TERMINAL_CLEANUP_FAILED',message:'sensitive never store'});
 normal.missingReferences={checked:3,recovered:1};
 normal.inventory.heldForReview=1;
 normal.postPaymentDispatch.ordersRequiringReview=2;
 const result=summarizeCommerceRun(normal);
 assert.equal(result.status,'attention');
 assert.equal(result.metrics.find(x=>x.key==='paymentExceptions').value,1);
 assert.equal(result.metrics.find(x=>x.key==='referencesUnresolved').value,2);
 assert.equal(result.metrics.find(x=>x.key==='deliveryReviewOrders').value,2);
 assert.ok(!JSON.stringify(result).includes('sensitive'));
});
test('incomplete summaries do not appear clean',()=>{
 const {normal}=summaries();
 delete normal.inventory.errors;
 assert.equal(summarizeCommerceRun(normal).code,'SUMMARY_UNAVAILABLE');
 assert.equal(summarizeCommerceRun(null).status,'attention');
});
test('webhook counters distinguish selection, actual claims, inactive skips and failed retries',()=>{
 const {webhook}=summaries();
 const result=summarizeWebhookRun(webhook);
 assert.equal(result.status,'completed');
 assert.equal(result.metrics.find(x=>x.key==='webhooksClaimed').value,2);
 assert.equal(result.metrics.find(x=>x.key==='webhooksSkippedInactive').value,1);
 webhook.counts.failed=1;
 assert.equal(summarizeWebhookRun(webhook).status,'attention');
 webhook.counts.failed=0;
 webhook.counts.dueRemaining=5;
 assert.equal(summarizeWebhookRun(webhook).status,'attention');
 webhook.counts.dueRemaining=null;
 const unknown=summarizeWebhookRun(webhook);
 assert.equal(unknown.code,'BACKLOG_UNAVAILABLE');
 assert.ok(!unknown.metrics.some(m=>m.key==='webhooksDueRemaining'));
});
test('run start and finish are scoped to an independent immutable run identity',()=>{
 const start=buildRunStart('run1','commerce_recovery',now);
 assert.deepEqual(start.filter,{_id:'run1'});
 assert.equal(start.update.$setOnInsert.status,'running');
 assert.equal(start.update.$setOnInsert.finishedAt,null);
 const finish=buildRunFinish('run1','commerce_recovery',now,{status:'completed',code:'',metrics:[]});
 assert.deepEqual(finish.filter,{_id:'run1',job:'commerce_recovery',status:'running'});
 assert.equal(finish.update.$set.status,'completed');
});
test('monitoring persists start and finish around work, preserving original result',async()=>{
 const events=[];
 const value={success:true};
 const result=await executeMonitoredRecovery('commerce_recovery',async()=>{events.push('execute');return value;},()=>({status:'completed',code:'',metrics:[]}),{
  start:async(job)=>{events.push(job);return 'run1';},
  finish:async(id,job,at,summary)=>{events.push([id,job,summary.status]);},
 });
 assert.equal(result,value);
 assert.deepEqual(events,['commerce_recovery','execute',['run1','commerce_recovery','completed']]);
});
test('monitoring write failures do not stop or repeat actual job execution',async()=>{
 let executions=0, finishes=0;
 const execute=async()=>++executions;
 const summarize=()=>({status:'completed',code:'',metrics:[]});
 assert.equal(await executeMonitoredRecovery('webhook_retry',execute,summarize,{start:async()=>{throw Error('db');},finish:async()=>{finishes++;}}),1);
 assert.equal(await executeMonitoredRecovery('webhook_retry',execute,summarize,{start:async()=>'run2',finish:async()=>{finishes++;throw Error('db');}}),2);
 assert.equal(executions,2);
 assert.equal(finishes,1);
});
test('job failure records a generic code and preserves original thrown error even if finish fails',async()=>{
 const err=Error('private error');let captured;
 await assert.rejects(executeMonitoredRecovery('commerce_recovery',async()=>{throw err;},()=>{assert.fail('no summary expected');},{
  start:async()=>'run3',
  finish:async(id,job,at,summary)=>{captured=summary;throw Error('monitoring');},
 }), e=>e===err);
 assert.deepEqual(captured,{status:'failed',code:'RUN_FAILED',metrics:[]});
});
test('summary errors do not replace a successful job or report clean metrics',async()=>{
 let captured;
 const value=await executeMonitoredRecovery('webhook_retry',async()=>42,()=>{throw Error('summary');},{
  start:async()=>'run4',finish:async(id,job,at,summary)=>{captured=summary;},
 });
 assert.equal(value,42);
 assert.deepEqual(captured,{status:'attention',code:'SUMMARY_UNAVAILABLE',metrics:[]});
});
test('schedule interpretation follows real active config and frequent example',()=>{
 const daily=JSON.parse(read('vercel.json')).crons, frequent=JSON.parse(read('vercel.cron.pro.example.json')).crons;
 assert.equal(recoverySchedule(daily,'commerce_recovery').label,'Daily at 09:17 UTC');
 assert.equal(recoverySchedule(daily,'webhook_retry').overdueAfterMs,26*60*60*1000);
 assert.equal(recoverySchedule(frequent,'commerce_recovery').label,'Every 10 minutes');
 assert.equal(recoverySchedule(frequent,'webhook_retry').overdueAfterMs,20*60*1000);
 assert.equal(recoverySchedule([], 'webhook_retry').overdueAfterMs,null);
 assert.equal(recoverySchedule([{path:RECOVERY_JOB_PATHS.webhook_retry,schedule:'0 1 * * 1'}],'webhook_retry').label,'Custom schedule');
});
test('never observed, running, interrupted, completed, attention, failed and overdue remain distinct',()=>{
 const schedule=recoverySchedule(JSON.parse(read('vercel.json')).crons,'commerce_recovery');
 assert.equal(observedRunHealth(null,now,schedule),'never_observed');
 assert.equal(observedRunHealth({status:'running',startedAt:earlier(1000),finishedAt:null},now,schedule),'running');
 assert.equal(observedRunHealth({status:'running',startedAt:earlier(INTERRUPTED_RUN_MS),finishedAt:null},now,schedule),'interrupted');
 for(const status of ['completed','attention','failed']){
  const run={status,startedAt:earlier(10000),finishedAt:earlier(5000)};
  assert.equal(observedRunHealth(run,now,schedule),status);
  assert.equal(observedRunHealth({...run,startedAt:earlier(schedule.overdueAfterMs),finishedAt:earlier(schedule.overdueAfterMs-1000)},now,schedule),'overdue');
 }
 assert.equal(observedRunHealth({status:'completed',startedAt:earlier(1000),finishedAt:null},now,schedule),'unknown');
});
test('both endpoints monitor only after existing bearer authorization, keep schedules and retry guards',()=>{
 const commerce=read('src/app/api/internal/bloomwebsites/commerce-recovery/route.ts');
 const webhook=read('src/app/api/internal/webhooks/retry/route.ts');
 assert.ok(commerce.indexOf('if (!isAuthorized(request))')<commerce.indexOf('await monitorRecoveryJob('));
 assert.ok(webhook.indexOf('if (!cronSecret || authHeader !==')<webhook.indexOf('await monitorRecoveryJob('));
 assert.match(commerce,/passes: 3, batchSize: 25/);
 assert.match(webhook,/await assertSafeWebhookUrl\(claimedLog.url\)/);
 assert.match(webhook,/attempts: \{ \$lt: 6 \}/);
 assert.match(webhook,/\.limit\(50\)/);
 assert.match(webhook,/counts\.dueRemaining = await WebhookLog.countDocuments/);
});
test('monitor schema only retains telemetry for 30 days and shares the expected metric keys',()=>{
 const schema=read('src/models/RecoveryJobRun.ts');
 for(const key of METRIC_KEYS) assert.ok(schema.includes('"'+key+'"'));
 for(const job of RECOVERY_JOBS) assert.ok(schema.includes('"'+job+'"'));
 assert.equal(RUN_RETENTION_SECONDS,30*24*60*60);
 assert.match(schema,/expireAfterSeconds: 30 \* 24 \* 60 \* 60/);
 assert.doesNotMatch(schema,/payload:|signature:|customer:|shopId:|providerPaymentId:/);
});
test('job health is read only and independently authorized by the commerce page',()=>{
 const page=read('src/app/admin/commerce-operations/page.tsx');
 const auth=page.indexOf('if (!authorized) redirect'), health=page.indexOf('readRecoveryJobHealth().catch');
 assert.ok(auth>=0 && health>auth);
 const reader=read('src/lib/bloom-websites/operations/readRecoveryJobHealth.ts');
 assert.match(reader,/limit\(5\)/);
 assert.match(reader,/maxTimeMS\(8000\)/);
 assert.doesNotMatch(reader,/\.(?:updateOne|updateMany|create|save|deleteOne|deleteMany|insertOne)\s*\(|monitorRecoveryJob|runBloomWebsiteCommerceRecovery/);
 const ui=read('src/app/admin/commerce-operations/RecoveryJobHealth.tsx');
 assert.match(ui,/manual protected requests/);
 assert.match(ui,/monitoring data is unavailable/);
});
