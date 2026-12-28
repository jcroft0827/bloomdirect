import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isPrelaunchHoldEnabled, areNewBloomWebsiteActivationsPaused } from "../src/lib/prelaunchHold.ts";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
test("public registration defaults open; emergency closure is explicit and independent", () => {
 for (const NODE_ENV of ["development","production","test"]) {
  assert.equal(isPrelaunchHoldEnabled({NODE_ENV}),false);
  assert.equal(isPrelaunchHoldEnabled({NODE_ENV,BLOOM_PRELAUNCH_HOLD:" TRUE "}),true);
  assert.equal(isPrelaunchHoldEnabled({NODE_ENV,BLOOM_PRELAUNCH_HOLD:"false"}),false);
  assert.equal(isPrelaunchHoldEnabled({NODE_ENV,BLOOM_NEW_WEBSITE_ACTIVATIONS:"true"}),false);
  assert.equal(areNewBloomWebsiteActivationsPaused({NODE_ENV,BLOOM_PRELAUNCH_HOLD:"false"}),true);
 }
});
test("website checkout and initial publishing enforce activation hold", () => {
 assert.match(read("src/app/api/websites/billing/checkout/route.ts"), /areNewBloomWebsiteActivationsPaused\(\)/);
 assert.match(read("src/app/api/websites/launch/route.ts"), /body.action === "publish" && areNewBloomWebsiteActivationsPaused\(\)/);
});
test("GBD Pro subscription remains independent", () => {
 assert.doesNotMatch(read("src/app/api/billing/checkout/route.ts"), /isPrelaunchHoldEnabled|areNewBloomWebsiteActivationsPaused/);
});
