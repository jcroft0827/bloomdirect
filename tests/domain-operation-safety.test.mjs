import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { buildDomainOperationClaim, claimedDomainFilter, finishDomainOperation, domainEvidenceFilter, buildLaunchCommitFilter } from '../src/lib/bloom-websites/launchSafetyPolicy.ts';
import { getBloomWebsiteVercelStatus, removeBloomWebsiteDomainFromVercel, addBloomWebsiteDomainToVercel, SafeDomainOperationFailure } from '../src/lib/bloom-websites/vercel-domain-provisioning.ts';

const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const now=new Date('2026-12-18T15:00:00Z');
const domain={websiteId:'site',shopId:'shop',customDomain:'shop.example.com',verificationToken:'proof',revision:null};

test('destructive operation claims are scoped, require non-live state, invalidate routing and do not free the hostname',()=>{
  const claim=buildDomainOperationClaim(domain,'op','remove',now);
  assert.deepEqual(claim.filter,{_id:'site',shop:'shop',customDomain:'shop.example.com',domainVerificationToken:'proof',domainRevision:null,domainOperationId:null,status:{$in:['preview','paused']}});
  assert.deepEqual(claim.update.$set,{domainRevision:'op',domainOperationId:'op',domainOperationKind:'remove',domainOperationStartedAt:now,domainRoutingReady:false,domainRoutingVerifiedAt:null});
  assert.equal(claim.update.$set.customDomain,undefined);
});
test('attach uses the same exclusive fence and requires verified ownership',()=>{
  const claim=buildDomainOperationClaim({...domain,revision:'prior'},'next','attach',now);
  assert.equal(claim.filter.domainVerified,true);
  assert.equal(claim.filter.domainOperationId,null);
  assert.equal(claim.filter.domainRevision,'prior');
  assert.equal(claim.update.$set.domainRevision,'next');
});
test('legacy blank fields can claim but a populated domain/token cannot match blank evidence',()=>{
  const claim=buildDomainOperationClaim({...domain,customDomain:'',verificationToken:''},'new','replace',now);
  assert.deepEqual(claim.filter.customDomain,{$in:['',null]});
  assert.deepEqual(claim.filter.domainVerificationToken,{$in:['',null]});
});
test('only the owner operation can release its claim; revision survives release',()=>{
  assert.deepEqual(claimedDomainFilter(domain,'op'),{_id:'site',shop:'shop',customDomain:domain.customDomain,domainVerificationToken:'proof',domainRevision:'op',domainOperationId:'op'});
  assert.deepEqual(finishDomainOperation({domainRoutingReady:true}).$set,{domainRoutingReady:true,domainOperationId:null,domainOperationKind:null,domainOperationStartedAt:null});
  assert.equal(finishDomainOperation().$set.domainRevision,undefined);
  const launch=buildLaunchCommitFilter({...domain,action:'publish',publishedAt:null,routingVerifiedAt:now});
  assert.equal(launch.domainRevision,null); assert.equal(launch.domainOperationId,null);
  assert.equal(domainEvidenceFilter({...domain,revision:'next'}).domainRevision,'next');
});
test('destructive handlers claim before provider calls, only update domain after confirmed detach, and never roll back stale readiness',()=>{
  const source=read('src/app/api/websites/domain/route.ts');
  const change=source.slice(source.indexOf('async function changeDomain'),source.indexOf('export async function PATCH'));
  assert.ok(change.indexOf('await BloomWebsite.updateOne(claim.filter, claim.update)')<change.indexOf('await removeBloomWebsiteDomainFromVercel'));
  assert.ok(change.indexOf('await removeBloomWebsiteDomainFromVercel')<change.indexOf('await BloomWebsite.updateOne(owned, finishDomainOperation({'));
  assert.match(change,/if \(!detached.removed\) throw/);
  assert.match(change,/if \(!isDuplicateKeyError\(error\)\) throw error/);
  assert.doesNotMatch(source,/website\.save\(|previousState/);
});
test('attachment uses the claim before provider call; GET and launch carry the domain revision',()=>{
  const route=read('src/app/api/websites/domain/routing/route.ts');
  const post=route.slice(route.indexOf('export async function POST'));
  assert.ok(post.indexOf('await BloomWebsite.updateOne(claim.filter, claim.update)')<post.indexOf('await addBloomWebsiteDomainToVercel'));
  assert.match(post,/persistRoutingStatus\(website, auth.shopId, customDomain, status.routingReady, operationId\)/);
  assert.match(route,/revision: website.domainRevision \?\? null/);
  const launch=read('src/app/api/websites/launch/route.ts');
  assert.match(launch,/if \(website.domainOperationId\)/);
  assert.match(launch,/routingVerifiedAt, revision,/);
});

const okDomain=()=>Response.json({name:'shop.example.com',apexName:'example.com',verified:true});
const okProject=()=>Response.json({id:'test-project',name:'test-project'});
const okConfig=()=>Response.json({misconfigured:false,configuredBy:'CNAME'});
const err=status=>Response.json({error:{message:'mock provider error'}},{status});
async function mockedProvider(responses, run) {
  const keys=['VERCEL_API_TOKEN','VERCEL_PROJECT_ID','VERCEL_TEAM_ID'];
  const old=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
  const original=globalThis.fetch, requests=[];
  Object.assign(process.env,{VERCEL_API_TOKEN:'test-token',VERCEL_PROJECT_ID:'test-project',VERCEL_TEAM_ID:''});
  globalThis.fetch=async (url,init)=>{
    requests.push({url,method:init.method||'GET'});
    assert.equal(init.redirect,'error');
    const next=responses.shift(); assert.ok(next,'unexpected provider call');
    if(next instanceof Error) throw next;
    return next;
  };
  try { await run(requests); assert.equal(responses.length,0); }
  finally { globalThis.fetch=original; for(const k of keys){if(old[k]===undefined) delete process.env[k]; else process.env[k]=old[k];} }
}
test('provider 401/403/429/500 and network failures are not proof of hostname absence',async()=>{
  for(const failure of [err(401),err(403),err(429),err(500),new Error('network timeout')]) {
    await mockedProvider([failure],async requests=>{
      await assert.rejects(removeBloomWebsiteDomainFromVercel(domain.customDomain));
      assert.equal(requests.length,1);
    });
  }
});
test('explicit project-domain 404 is absence; detach requires successful delete and observed absence',async()=>{
  await mockedProvider([err(404),okProject()],async requests=>{
    assert.equal((await removeBloomWebsiteDomainFromVercel(domain.customDomain)).removed,true);
    assert.equal(requests.length,2);
  });
  await mockedProvider([okDomain(),okConfig(),new Response(null,{status:204}),err(404),okProject()],async requests=>{
    assert.equal((await removeBloomWebsiteDomainFromVercel(domain.customDomain)).removed,true);
    assert.deepEqual(requests.map(x=>x.method),['GET','GET','DELETE','GET','GET']);
  });
  await mockedProvider([okDomain(),okConfig(),new Response(null,{status:204}),err(500)],async()=>{
    await assert.rejects(removeBloomWebsiteDomainFromVercel(domain.customDomain));
  });
});
test('known attached domain does not repeat POST; ambiguous attachment errors are propagated',async()=>{
  await mockedProvider([okDomain(),okConfig(),okDomain(),okConfig()],async requests=>{
    assert.equal((await addBloomWebsiteDomainToVercel(domain.customDomain)).routingReady,true);
    assert.ok(requests.every(x=>x.method==='GET'));
  });
  await mockedProvider([err(404),okProject(),err(500)],async requests=>{
    await assert.rejects(addBloomWebsiteDomainToVercel(domain.customDomain));
    assert.deepEqual(requests.map(x=>x.method),['GET','GET','POST']);
  });
});
test('provider outage cannot become a false successful routing observation',async()=>{
  await mockedProvider([err(503)],async()=>await assert.rejects(getBloomWebsiteVercelStatus(domain.customDomain)));
});

test('pre-mutation read failure and definitive rejection are retryable; post-mutation ambiguity is not',async()=>{
  await mockedProvider([err(503)],async()=>{
    await assert.rejects(addBloomWebsiteDomainToVercel(domain.customDomain),SafeDomainOperationFailure);
  });
  await mockedProvider([err(404),okProject(),err(403),err(404),okProject()],async()=>{
    await assert.rejects(addBloomWebsiteDomainToVercel(domain.customDomain),SafeDomainOperationFailure);
  });
  await mockedProvider([okDomain(),okConfig(),err(403)],async()=>{
    await assert.rejects(removeBloomWebsiteDomainFromVercel(domain.customDomain),SafeDomainOperationFailure);
  });
  await mockedProvider([err(404),okProject(),Response.json({name:domain.customDomain}),err(404),okProject()],async()=>{
    await assert.rejects(addBloomWebsiteDomainToVercel(domain.customDomain),e=>!(e instanceof SafeDomainOperationFailure));
  });
  await mockedProvider([okDomain(),okConfig(),new Response(null,{status:204}),err(500)],async()=>{
    await assert.rejects(removeBloomWebsiteDomainFromVercel(domain.customDomain),e=>!(e instanceof SafeDomainOperationFailure));
  });
});

test('404 for an inaccessible project never releases a hostname',async()=>{
  await mockedProvider([err(404),err(404)],async requests=>{
    await assert.rejects(removeBloomWebsiteDomainFromVercel(domain.customDomain),SafeDomainOperationFailure);
    assert.deepEqual(requests.map(x=>x.method),['GET','GET']);
  });
  await mockedProvider([err(404),Response.json({id:'other',name:'different'})],async()=>{
    await assert.rejects(removeBloomWebsiteDomainFromVercel(domain.customDomain),SafeDomainOperationFailure);
  });
});
