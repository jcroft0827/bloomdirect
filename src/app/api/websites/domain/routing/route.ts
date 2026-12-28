import { randomUUID } from "node:crypto";
import authOptions from "@/lib/auth";
import { buildDomainOperationClaim, claimedDomainFilter, domainEvidenceFilter, finishDomainOperation, DOMAIN_OPERATION_MESSAGE } from "@/lib/bloom-websites/launchSafetyPolicy";
import {
  addBloomWebsiteDomainToVercel,
  SafeDomainOperationFailure,
  getBloomWebsiteVercelStatus,
} from "@/lib/bloom-websites/vercel-domain-provisioning";
import { connectToDB } from "@/lib/mongoose";
import BloomWebsite from "@/models/BloomWebsite";
import Shop from "@/models/Shop";
import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

type WebsiteLean = {
  _id: unknown;
  customDomain?: string;
  domainVerified?: boolean;
  domainRoutingReady?: boolean;
  domainRoutingVerifiedAt?: Date | null;
};

async function getSessionShop(): Promise<
  | {
      shopId: string;
    }
  | {
      response: NextResponse;
    }
> {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return {
      response: NextResponse.json(
        { error: "Unauthorized" },
        { status: 401 },
      ),
    };
  }

  await connectToDB();

  const shop = await Shop.findById(session.user.id)
    .select("_id isSuspended")
    .lean<{ _id: unknown; isSuspended?: boolean } | null>();

  if (!shop) {
    return {
      response: NextResponse.json(
        { error: "Shop not found." },
        { status: 404 },
      ),
    };
  }

  if (shop.isSuspended) {
    return {
      response: NextResponse.json(
        { error: "Suspended shops cannot configure website routing." },
        { status: 403 },
      ),
    };
  }

  return {
    shopId: session.user.id,
  };
}

async function getWebsite(shopId: string) {
  return BloomWebsite.findOne({
    shop: shopId,
  }).select(
    "_id customDomain domainVerified domainVerificationToken domainRoutingReady domainRoutingVerifiedAt domainRevision domainOperationId",
  );
}

async function persistRoutingStatus(
  website: NonNullable<Awaited<ReturnType<typeof getWebsite>>>,
  shopId: string,
  customDomain: string,
  routingReady: boolean,
  operationId?: string,
) {
  const verifiedAt = routingReady ? new Date() : null;
  const evidence = {
    websiteId: website._id.toString(), shopId, customDomain,
    verificationToken: website.domainVerificationToken || "",
    revision: website.domainRevision ?? null,
  };
  const filter = operationId ? claimedDomainFilter(evidence, operationId) : domainEvidenceFilter(evidence);
  const fields = { domainRoutingReady: routingReady, domainRoutingVerifiedAt: verifiedAt };
  const result = await BloomWebsite.updateOne(
    { ...filter, domainVerified: true },
    operationId ? finishDomainOperation(fields) : { $set: fields },
  );
  return { saved: result.matchedCount === 1, verifiedAt };
}

export async function GET() {
  try {
    const auth = await getSessionShop();

    if ("response" in auth) {
      return auth.response;
    }

    const website = await getWebsite(auth.shopId);

    if (!website) {
      return NextResponse.json(
        { error: "BloomWebsite not found." },
        { status: 404 },
      );
    }

    if (website.domainOperationId) {
      return NextResponse.json({ error: DOMAIN_OPERATION_MESSAGE }, { status: 409 });
    }
    const customDomain = website.customDomain?.trim().toLowerCase() || "";

    if (!customDomain) {
      return NextResponse.json({
        success: true,
        ownershipVerified: false,
        routing: {
          providerConfigured: false,
          attached: false,
          projectVerified: false,
          routingReady: false,
          configuredBy: null,
          dnsRecord: null,
          providerVerification: [],
          message: "Save a custom domain first.",
        },
      });
    }

    if (!website.domainVerified || !website.domainVerificationToken) {
      return NextResponse.json({
        success: true,
        ownershipVerified: false,
        routing: {
          providerConfigured: false,
          attached: false,
          projectVerified: false,
          routingReady: false,
          configuredBy: null,
          dnsRecord: null,
          providerVerification: [],
          message:
            "Verify domain ownership with Bloom before configuring storefront routing.",
        },
      });
    }

    const status = await getBloomWebsiteVercelStatus(customDomain);

    const persisted = await persistRoutingStatus(website, auth.shopId, customDomain, status.routingReady);
    if (!persisted.saved) {
      return NextResponse.json({ error: "The domain changed during routing verification. Refresh and try again." }, { status: 409 });
    }

    return NextResponse.json({
      success: true,
      ownershipVerified: true,
      routing: status,
      routingVerifiedAt: persisted.verifiedAt?.toISOString() || null,
    });
  } catch (error) {
    console.error("Failed to load BloomWebsite routing status:", error);

    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Unable to check storefront routing.",
      },
      { status: 502 },
    );
  }
}

export async function POST() {
  try {
    const auth = await getSessionShop();

    if ("response" in auth) {
      return auth.response;
    }

    const website = await getWebsite(auth.shopId);

    if (!website) {
      return NextResponse.json(
        { error: "BloomWebsite not found." },
        { status: 404 },
      );
    }

    if (website.domainOperationId) {
      return NextResponse.json({ error: DOMAIN_OPERATION_MESSAGE }, { status: 409 });
    }
    const customDomain = website.customDomain?.trim().toLowerCase() || "";

    if (!customDomain) {
      return NextResponse.json(
        { error: "Save a custom domain before connecting hosting." },
        { status: 400 },
      );
    }

    if (!website.domainVerified || !website.domainVerificationToken) {
      return NextResponse.json(
        {
          error:
            "Bloom must verify domain ownership before connecting storefront hosting.",
        },
        { status: 409 },
      );
    }

    const operationId = randomUUID();
    const claim = buildDomainOperationClaim({
      websiteId: website._id.toString(), shopId: auth.shopId, customDomain,
      verificationToken: website.domainVerificationToken, revision: website.domainRevision ?? null,
    }, operationId, "attach", new Date());
    const acquired = await BloomWebsite.updateOne(claim.filter, claim.update);
    if (acquired.matchedCount !== 1) {
      return NextResponse.json({ error: DOMAIN_OPERATION_MESSAGE }, { status: 409 });
    }
    // Pending claims are intentionally retained when the external outcome
    // is uncertain. They cannot be expired while the provider may act.
    let status;
    try {
      status = await addBloomWebsiteDomainToVercel(customDomain);
    } catch (error) {
      if (error instanceof SafeDomainOperationFailure) {
        const released = await BloomWebsite.updateOne(claimedDomainFilter({
          websiteId: website._id.toString(), shopId: auth.shopId, customDomain,
          verificationToken: website.domainVerificationToken, revision: website.domainRevision ?? null,
        }, operationId), finishDomainOperation());
        return NextResponse.json({ error: released.matchedCount === 1 ? error.message : DOMAIN_OPERATION_MESSAGE }, { status: 409 });
      }
      console.error("BloomWebsite domain attachment requires review:", error);
      return NextResponse.json({ error: DOMAIN_OPERATION_MESSAGE }, { status: 409 });
    }
    const persisted = await persistRoutingStatus(website, auth.shopId, customDomain, status.routingReady, operationId);
    if (!persisted.saved) {
      return NextResponse.json({ error: "The domain changed during routing verification. Refresh and try again." }, { status: 409 });
    }

    return NextResponse.json({
      success: true,
      ownershipVerified: true,
      routing: status,
      routingVerifiedAt: persisted.verifiedAt?.toISOString() || null,
    });
  } catch (error) {
    console.error("Failed to provision BloomWebsite domain routing:", error);

    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Unable to connect storefront hosting.",
      },
      { status: 502 },
    );
  }
}
