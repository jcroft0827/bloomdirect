import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
test('payment route separates sandbox authorization from coupon release', () => {
  const src = read('src/app/api/websites/storefront/[previewSlug]/checkout/payment/prepare/route.ts');
  assert.match(src, /access\.mode === "owner_preview"/);
  assert.match(src, /couponProvider === "stripe" && couponOwnerUiSandboxReady\(\)/);
  assert.match(src, /authorizeCouponSandboxPreparation\(/);
  assert.match(src, /sandboxAuthorized: ownerSandboxAuthorized \|\| tokenSandboxAuthorized/);
  assert.match(src, /if \(hasCouponInput && !canRedeemCheckoutCoupon\(paymentMode\)\)/);
});
test('deep preparation guard matches approved owner sandbox', () => {
  const src = read('src/lib/bloom-websites/payments/prepareBloomWebsitePayment.ts');
  assert.match(src, /paymentMode === "sandbox" && couponOwnerUiSandboxReady\(\)/);
  assert.match(src, /if \(couponCode && !canRedeemCheckoutCoupon\(paymentMode\)\)/);
});
test('coupon dashboard no longer claims all redemption is disabled', () => {
  const src = read('src/components/websites/CouponsManager.tsx');
  assert.doesNotMatch(src, /Setup only — customers cannot redeem coupons yet/);
  assert.match(src, /Public coupon redemption will be enabled after release verification/);
});
test('production guard still blocks owner sandbox', () => {
  const src = read('src/lib/bloom-websites/coupons/authorizeCouponSandboxPreparation.ts');
  const policy = read("src/lib/bloom-websites/payments/checkoutPaymentPolicy.ts");
  assert.match(policy, /NODE_ENV === "development"/);
  assert.match(policy, /sk_test_/);
  assert.match(src, /isStripeTestCheckout\(env\)/);
  assert.match(src, /couponOwnerSandboxDatabaseReady\(\)/);
});
