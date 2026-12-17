import { NextResponse } from "next/server";
import { connectToDB } from "@/lib/mongoose";
import BloomWebsite from "@/models/BloomWebsite";
import { authorizeBloomWebsiteStorefrontAccess } from "@/lib/bloom-websites/authorizeBloomWebsiteStorefrontAccess";
import { couponOwnerSandboxDatabaseReady, couponOwnerUiSandboxReady } from "@/lib/bloom-websites/coupons/authorizeCouponSandboxPreparation";

import { isDevelopmentCheckout, isStripeTestCheckout } from "@/lib/bloom-websites/payments/checkoutPaymentPolicy";

/** A capability indicator, not a credential. Preparation rechecks access and test safety. */
export async function GET(request: Request, { params }: { params: Promise<{ previewSlug: string }> }) {
  if (!isDevelopmentCheckout()) return NextResponse.json({ error: "Not found." }, { status: 404, headers: { "Cache-Control": "no-store" } });
  const { previewSlug } = await params;
  await connectToDB();
  const website = await BloomWebsite.findOne({ previewSlug: previewSlug.trim().toLowerCase() })
    .select("_id shop status customDomain domainVerified paymentSettings.provider")
    .lean<any>();
  if (!website) return NextResponse.json({ enabled: false }, { headers: { "Cache-Control": "no-store" } });
  const access = await authorizeBloomWebsiteStorefrontAccess(request, website);
  // Do not expose whether a private test configuration exists to public users.
  if (!access.allowed || access.mode !== "owner_preview")
    return NextResponse.json({ enabled: false }, { headers: { "Cache-Control": "no-store" } });
  const checks = {
    developmentMode: isDevelopmentCheckout(),
    stripeTestKey: isStripeTestCheckout(),
    developmentDatabase: couponOwnerSandboxDatabaseReady(),
    stripeProvider: website.paymentSettings?.provider !== "fiserv",
  };
  return NextResponse.json({
    enabled: couponOwnerUiSandboxReady() && checks.stripeProvider && (website.status === "preview" || website.status === "live"),
    checks,
  }, { headers: { "Cache-Control": "no-store" } });
}
