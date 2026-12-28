import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import {
  BLOOM_WEBSITE_INTRO_START_MS as start,
  BLOOM_WEBSITE_INTRO_END_MS as end,
  bloomWebsiteCheckoutQuote,
} from "../src/lib/bloom-websites/billing/plans.ts";

// The app uses Next's @/ path alias. Resolve only these two pure modules
// for this dependency-free Node 24 test, then remove the hook.
const aliases = {
  "@/lib/prelaunchHold": new URL("../src/lib/prelaunchHold.ts", import.meta.url).href,
  "@/lib/bloom-websites/billing/plans": new URL("../src/lib/bloom-websites/billing/plans.ts", import.meta.url).href,
};
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(aliases[specifier] || specifier, context);
  },
});
const { getPublicBloomWebsiteMarketing } = await import("../src/lib/bloom-websites/publicMarketing.ts");
const { getHomeFaqs } = await import("../src/lib/homeFaqs.ts");
hook.deregister();

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
function withHold(value, fn) {
  const old = process.env.BLOOM_NEW_WEBSITE_ACTIVATIONS;
  try {
    if (value === undefined) delete process.env.BLOOM_NEW_WEBSITE_ACTIVATIONS;
    else process.env.BLOOM_NEW_WEBSITE_ACTIVATIONS = value;
    return fn();
  } finally {
    if (old === undefined) delete process.env.BLOOM_NEW_WEBSITE_ACTIVATIONS;
    else process.env.BLOOM_NEW_WEBSITE_ACTIVATIONS = old;
  }
}

test("marketing uses the exact checkout date window, including expiration", () => {
  for (const [time, expected] of [[start - 1, false], [start, true], [end - 1, true], [end, false]]) {
    const m = getPublicBloomWebsiteMarketing(time);
    const q = bloomWebsiteCheckoutQuote({ billingPeriod: "annual", nowMs: time });
    assert.equal(m.introOpen, expected);
    assert.equal(m.introOpen, q.discountCents > 0);
    assert.equal(Boolean(m.offerDescription), expected);
    assert.equal(m.annual, "$1,349");
    assert.equal(m.monthly, "$129");
    if (expected) {
      assert.equal(m.intro, "$999");
      assert.equal(m.discount, "$350");
      assert.equal(m.endDate, "February 14, 2027");
      assert.match(m.offerDescription, /\$999.*\$1,349\/year/);
      assert.match(m.eligibility, /first-time annual/);
      assert.match(m.eligibility, /Eastern time/);
    } else assert.doesNotMatch(getHomeFaqs(m).map(f => f.answer).join(" "), /\$999/);
  }
});

test("activation hold remains the single release control: unset or true is paused", () => {
  for (const value of [undefined, "true", "invalid"]) {
    withHold(value, () => {
      const m = getPublicBloomWebsiteMarketing(start);
      assert.equal(m.paused, true);
      assert.match(m.status, /temporarily paused/);
      assert.match(m.offerDescription, /^When subscriptions open/);
    });
  }
  withHold("false", () => {
    const m = getPublicBloomWebsiteMarketing(start);
    assert.equal(m.paused, false);
    assert.match(m.status, /publishing are open/);
    assert.doesNotMatch(m.offerDescription, /When subscriptions open/);
  });
});

test("sandbox offer override never affects public marketing", () => {
  const old = process.env.BLOOMWEBSITES_TEST_INTRO_OFFER;
  try {
    process.env.BLOOMWEBSITES_TEST_INTRO_OFFER = "true";
    assert.equal(getPublicBloomWebsiteMarketing(start - 1).introOpen, false);
    assert.equal(getPublicBloomWebsiteMarketing(end).introOpen, false);
  } finally {
    if (old === undefined) delete process.env.BLOOMWEBSITES_TEST_INTRO_OFFER;
    else process.env.BLOOMWEBSITES_TEST_INTRO_OFFER = old;
  }
});

test("hero, pricing and FAQ use one server-calculated state and FAQ JSON-LD uses the shown answers", () => {
  const page = read("src/app/page.tsx");
  assert.match(page, /const marketing = getPublicBloomWebsiteMarketing\(\)/);
  assert.match(page, /const homeFaqs = getHomeFaqs\(marketing\)/);
  assert.match(page, /<HomeHero marketing=\{marketing\}/);
  assert.match(page, /<HomePricing marketing=\{marketing\}/);
  assert.match(page, /<HomeFAQ faqs=\{homeFaqs\}/);
  assert.match(page, /mainEntity: homeFaqs\.map/);
  assert.match(page, /export const dynamic = "force-dynamic"/);
  assert.match(page, /price: String\(BLOOM_WEBSITE_ANNUAL_PRICE_CENTS \/ 100\)/);
  for (const path of ["src/components/HomeHero.tsx", "src/components/HomePricing.tsx"]) {
    const source = read(path);
    assert.match(source, /marketing\.introOpen/);
    assert.match(source, /marketing\.intro/);
    assert.match(source, /marketing\.annual/);
    assert.match(source, /marketing\.eligibility/);
    assert.match(source, /marketing\.paused/);
  }
});

test("public landing pages and guides use the current hold, not a stale literal launch status", () => {
  for (const path of [
    "src/app/florist-websites/page.tsx",
    "src/app/florist-ecommerce/page.tsx",
    "src/app/switch-florist-website/page.tsx",
    "src/app/blog/florist-website-seo/page.tsx",
    "src/app/blog/how-much-does-a-florist-website-cost/page.tsx",
  ]) {
    const source = read(path);
    assert.match(source, /getPublicBloomWebsiteMarketing\(\)/);
    assert.match(source, /export const dynamic = "force-dynamic"/);
    assert.match(source, /\{marketing\.status\}/);
    assert.doesNotMatch(source, /publishing (?:is |are )?(?:coming soon|paused)|activations are temporarily paused/i);
  }
});
