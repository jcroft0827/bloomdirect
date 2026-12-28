import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { areNewBloomWebsiteActivationsPaused } from "../src/lib/prelaunchHold.ts";
const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
test('new website activations default paused in all environments and can be explicitly opened', () => {
 for (const NODE_ENV of ["development","production","test"]) {
  for (const flag of [undefined,"","bad","true"," TRUE "]) {
   assert.equal(areNewBloomWebsiteActivationsPaused({NODE_ENV,BLOOM_NEW_WEBSITE_ACTIVATIONS:flag}),true);
  }
  assert.equal(areNewBloomWebsiteActivationsPaused({NODE_ENV,BLOOM_NEW_WEBSITE_ACTIVATIONS:"false"}),false);
 }
});
test('website billing server refuses new checkout before Stripe session creation', () => {
 const s=read('src/app/api/websites/billing/checkout/route.ts');
 const gate=s.indexOf('if (areNewBloomWebsiteActivationsPaused())'), create=s.indexOf('stripe.checkout.sessions.create');
 assert.ok(gate>=0 && create>gate);
 assert.match(s, /WEBSITE_ACTIVATION_PAUSED/);
});
test('new publishing is blocked server-side but existing paused websites can resume', () => {
 const s=read('src/app/api/websites/launch/route.ts');
 assert.match(s, /body\.action === "publish" && areNewBloomWebsiteActivationsPaused\(\)/);
 assert.match(s, /"resume"/);
});
test('launch passes paused flag and billing component hides Subscribe button', () => {
 const p=read('src/app/dashboard/websites/launch/page.tsx');
 const c=read('src/components/websites/BloomWebsiteBillingCard.tsx');
 assert.match(p, /activationsPaused=\{areNewBloomWebsiteActivationsPaused\(\)\}/);
 assert.match(c, /\{activationsPaused \? \(/);
 assert.match(c, /Publishing coming soon/);
 assert.match(c, /if \(billing\.hasAccess\)/);
});
test('public signup stays open and GBD Pro checkout independent', () => {
 const s=read('src/lib/prelaunchHold.ts');
 assert.match(s, /BLOOM_PRELAUNCH_HOLD/);
 assert.doesNotMatch(read('src/app/api/billing/checkout/route.ts'), /areNewBloomWebsiteActivationsPaused/);
});
