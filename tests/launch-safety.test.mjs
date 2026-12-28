import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { hasPublishedHistory, stripeLaunchPaymentsReady, domainEvidenceFilter, buildLaunchCommitFilter } from '../src/lib/bloom-websites/launchSafetyPolicy.ts';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const at=new Date('2026-12-17T15:00:00Z');
const args={websiteId:'site',shopId:'shop',action:'publish',publishedAt:null,customDomain:'flower.example.com',verificationToken:'token',routingVerifiedAt:at};
test('paused legacy records cannot resume without genuine publication history',()=>{
 for(const value of [undefined,null,'2026-12-17',new Date('bad'),new Date(0),true]){
  assert.equal(hasPublishedHistory(value),false);
  assert.equal(buildLaunchCommitFilter({...args,action:'resume',publishedAt:value}),null);
 }
 assert.equal(hasPublishedHistory(at),true);
 assert.equal(buildLaunchCommitFilter({...args,action:'resume',publishedAt:at}).status,'paused');
});
test('Fiserv/unknown provider cannot satisfy launch payment readiness',()=>{
 assert.equal(stripeLaunchPaymentsReady('stripe',true),true);
 for(const provider of ['fiserv',undefined,'other']) assert.equal(stripeLaunchPaymentsReady(provider,true),false);
 assert.equal(stripeLaunchPaymentsReady('stripe',false),false);
});
test('ownership evidence binds the precise site, shop, hostname and verification token',()=>{
 assert.deepEqual(domainEvidenceFilter(args),{_id:'site',shop:'shop',customDomain:'flower.example.com',domainVerificationToken:'token',domainRevision:null,domainOperationId:null});
});
test('final live write requires unchanged lifecycle, domain proof, Stripe selection, routing and paid access',()=>{
 const filter=buildLaunchCommitFilter(args);
 assert.deepEqual(filter,{_id:'site',shop:'shop',customDomain:args.customDomain,domainVerificationToken:'token',domainRevision:null,domainOperationId:null,status:'preview',publishedAt:null,domainVerified:true,domainRoutingReady:true,domainRoutingVerifiedAt:at,'paymentSettings.enabled':true,'paymentSettings.provider':'stripe','billing.status':{$in:['active','trialing','past_due']}});
 assert.equal(buildLaunchCommitFilter({...args,customDomain:''}),null);
 assert.equal(buildLaunchCommitFilter({...args,verificationToken:''}),null);
});
test('both first-publish hold and resume history guard precede live routing/provider work',()=>{
 const route=read('src/app/api/websites/launch/route.ts');
 const hold=route.indexOf('body.action === "publish" && areNewBloomWebsiteActivationsPaused()');
 const history=route.indexOf('body.action === "resume" && !hasPublishedHistory(website.publishedAt)');
 const routing=route.indexOf('await getBloomWebsiteVercelStatus(customDomain)');
 assert.ok(hold>=0 && history>=0 && routing>hold && routing>history);
 assert.match(route,/routingSaved.matchedCount !== 1/);
 assert.match(route,/findOneAndUpdate\(\s*commitFilter,\s*update,/);
 assert.match(route,/const routingFilter = \{ \.\.\.evidence, status: expectedStatus, domainVerified: true \}/);
});
test('stale DNS verification and provider routing observations cannot be written onto a changed domain',()=>{
 const domain=read('src/app/api/websites/domain/route.ts');
 const routing=read('src/app/api/websites/domain/routing/route.ts');
 assert.match(domain,/await BloomWebsite.updateOne\(\s*domainEvidenceFilter\(/);
 assert.match(domain,/if \(saved.matchedCount !== 1\)/);
 assert.match(routing,/operationId \? claimedDomainFilter\(evidence, operationId\) : domainEvidenceFilter\(evidence\)/);
 assert.equal((routing.match(/if \(!persisted.saved\)/g)||[]).length,2);
});
test('launch readiness and paused dashboard use the same server safety rules',()=>{
 const ready=read('src/lib/bloom-websites/getBloomWebsiteLaunchReadiness.ts');
 const page=read('src/app/dashboard/websites/launch/page.tsx');
 assert.match(ready,/stripeLaunchPaymentsReady\(website.paymentSettings\?\.provider, merchantReadiness.ready\)/);
 assert.match(page,/refreshedWebsite.status === "paused" && !hasPublishedHistory\(refreshedWebsite.publishedAt\)/);
});
