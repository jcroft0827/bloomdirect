import { randomBytes } from "crypto";
import { resolveTxt } from "dns/promises";

import authOptions from "@/lib/auth";
import { buildDomainOperationClaim, claimedDomainFilter, domainEvidenceFilter, finishDomainOperation, DOMAIN_OPERATION_MESSAGE, type DomainSnapshot } from "@/lib/bloom-websites/launchSafetyPolicy";
import { connectToDB } from "@/lib/mongoose";
import { isVercelDomainProvisioningConfigured, removeBloomWebsiteDomainFromVercel, SafeDomainOperationFailure } from "@/lib/bloom-websites/vercel-domain-provisioning";
import BloomWebsite from "@/models/BloomWebsite";
import Shop from "@/models/Shop";
import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

const VERIFICATION_PREFIX = "bloom-site-verification=";

function normalizeDomain(value: unknown) {
  if (typeof value !== "string") {
    return "";
  }

  let candidate = value.trim().toLowerCase();

  candidate = candidate.replace(/^https?:\/\//, "");
  candidate = candidate.replace(/\/.*$/, "");
  candidate = candidate.replace(/\.$/, "");

  return candidate;
}

function isValidDomain(domain: string) {
  if (!domain || domain.length > 253 || domain.includes(" ")) {
    return false;
  }

  if (
    domain === "localhost" ||
    domain.endsWith(".localhost") ||
    domain === "getbloomdirect.com" ||
    domain.endsWith(".getbloomdirect.com")
  ) {
    return false;
  }

  const labels = domain.split(".");

  if (labels.length < 2) {
    return false;
  }

  return labels.every((label) => {
    if (!label || label.length > 63) {
      return false;
    }

    return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label);
  });
}

function createVerificationToken() {
  return randomBytes(24).toString("hex");
}

function isDuplicateKeyError(error: unknown) {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === 11000,
  );
}

function getVerificationRecord(domain: string, token: string) {
  return {
    type: "TXT" as const,
    name: `_bloomverify.${domain}`,
    value: `${VERIFICATION_PREFIX}${token}`,
  };
}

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
        { error: "Suspended shops cannot update their BloomWebsite." },
        { status: 403 },
      ),
    };
  }

  return {
    shopId: session.user.id,
  };
}

const DOMAIN_FIELDS = "_id status customDomain domainVerified domainVerificationToken domainVerifiedAt domainRoutingReady domainRoutingVerifiedAt domainRevision domainOperationId";

type DomainDocument = {
  _id: { toString(): string };
  customDomain?: string;
  domainVerificationToken?: string;
  domainRevision?: string | null;
  domainVerified?: boolean;
  domainVerifiedAt?: Date | null;
  status?: string;
};

function operationConflict(message = DOMAIN_OPERATION_MESSAGE) {
  return NextResponse.json({ error: message }, { status: 409 });
}

function snapshot(website: DomainDocument, shopId: string): DomainSnapshot {
  return {
    websiteId: website._id.toString(), shopId,
    customDomain: website.customDomain || "",
    verificationToken: website.domainVerificationToken || "",
    revision: website.domainRevision ?? null,
  };
}

async function ensureVerificationToken(website: DomainDocument, shopId: string) {
  if (website.domainVerificationToken) return website.domainVerificationToken;
  // Legacy live records without a token must be reviewed, not reset by GET.
  if (website.status === "live") return null;
  const token = createVerificationToken();
  const saved = await BloomWebsite.updateOne(
    { ...domainEvidenceFilter(snapshot(website, shopId)), status: { $in: ["preview", "paused"] } },
    { $set: { domainVerificationToken: token, domainVerified: false, domainVerifiedAt: null, domainRoutingReady: false, domainRoutingVerifiedAt: null } },
  );
  return saved.matchedCount === 1 ? token : null;
}

function domainResponse(website: DomainDocument, customDomain: string, token: string | null) {
  return NextResponse.json({ success: true, website: {
    id: website._id.toString(), customDomain,
    domainVerified: Boolean(token && website.domainVerificationToken && website.domainVerified),
    domainVerifiedAt: token && website.domainVerificationToken ? website.domainVerifiedAt ?? null : null,
    verification: token ? getVerificationRecord(customDomain, token) : null,
  } });
}

export async function GET() {
  try {
    const auth = await getSessionShop();
    if ("response" in auth) return auth.response;
    const website = await BloomWebsite.findOne({ shop: auth.shopId }).select(DOMAIN_FIELDS);
    if (!website) return NextResponse.json({ error: "BloomWebsite not found." }, { status: 404 });
    if (website.domainOperationId) return operationConflict();
    const domain = normalizeDomain(website.customDomain);
    if (!domain) return domainResponse(website, "", null);
    const token = await ensureVerificationToken(website, auth.shopId);
    if (!token) return operationConflict();
    return domainResponse(website, domain, token);
  } catch (error) {
    console.error("Failed to load BloomWebsite domain:", error);
    return NextResponse.json({ error: "Failed to load your website domain." }, { status: 500 });
  }
}

/** Hold the old hostname in the unique index until the provider confirms
 * detachment. Never roll a prior verification/routing snapshot back into a
 * newer website. An uncertain provider outcome retains the durable claim. */
async function changeDomain(website: DomainDocument, shopId: string, customDomain: string) {
  if (website.status === "live") return operationConflict("Pause your BloomWebsite before changing or removing its public domain.");
  const prior = snapshot(website, shopId);
  if (prior.customDomain && !isVercelDomainProvisioningConfigured()) {
    return operationConflict("Bloom hosting is not configured to safely detach the existing domain. Contact support.");
  }
  const operationId = createVerificationToken();
  const claim = buildDomainOperationClaim(prior, operationId, customDomain ? "replace" : "remove", new Date());
  const acquired = await BloomWebsite.updateOne(claim.filter, claim.update);
  if (acquired.matchedCount !== 1) return operationConflict();
  const owned = claimedDomainFilter(prior, operationId);

  if (prior.customDomain) {
    try {
      const detached = await removeBloomWebsiteDomainFromVercel(prior.customDomain);
      if (!detached.removed) throw new Error(detached.message);
    } catch (error) {
      if (error instanceof SafeDomainOperationFailure) {
        const released = await BloomWebsite.updateOne(owned, finishDomainOperation());
        return operationConflict(released.matchedCount === 1 ? error.message : DOMAIN_OPERATION_MESSAGE);
      }
      // Do not release on an uncertain outcome. The provider may still be
      // processing the removal. The old hostname remains reserved.
      console.error("BloomWebsite domain detachment requires review:", error);
      return operationConflict();
    }
  }

  const verificationToken = customDomain ? createVerificationToken() : "";
  try {
    const saved = await BloomWebsite.updateOne(owned, finishDomainOperation({
      customDomain, domainVerificationToken: verificationToken,
      domainVerified: false, domainVerifiedAt: null,
      domainRoutingReady: false, domainRoutingVerifiedAt: null,
    }), { runValidators: true });
    if (saved.matchedCount !== 1) return operationConflict();
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    // Another website won the new domain while the old one was still
    // reserved. Detachment completed; keep the old hostname but do NOT
    // restore routing-ready, since the old hosting connection was removed.
    const released = await BloomWebsite.updateOne(owned, finishDomainOperation());
    if (released.matchedCount !== 1) return operationConflict();
    return operationConflict(prior.customDomain
      ? "That domain was connected to another BloomWebsite. Your previous domain is still saved, but hosting must be reconnected before publishing."
      : "That domain is already connected to another BloomWebsite.");
  }
  return domainResponse({ _id: website._id, domainVerified: false, domainVerifiedAt: null, domainVerificationToken: verificationToken }, customDomain, verificationToken || null);
}

export async function PATCH(request: Request) {
  try {
    const auth = await getSessionShop();
    if ("response" in auth) return auth.response;
    const body = await request.json().catch(() => null);
    const customDomain = normalizeDomain(body?.customDomain);
    if (!isValidDomain(customDomain)) return NextResponse.json({ error: "Enter a valid domain such as flowershop.com or www.flowershop.com." }, { status: 400 });
    const website = await BloomWebsite.findOne({ shop: auth.shopId }).select(DOMAIN_FIELDS);
    if (!website) return NextResponse.json({ error: "BloomWebsite not found." }, { status: 404 });
    if (website.domainOperationId) return operationConflict();
    if (normalizeDomain(website.customDomain) === customDomain) {
      const token = await ensureVerificationToken(website, auth.shopId);
      if (!token) return operationConflict();
      return domainResponse(website, customDomain, token);
    }
    // Friendly early conflict check; the unique index remains authoritative.
    if (await BloomWebsite.exists({ _id: { $ne: website._id }, customDomain })) {
      return operationConflict("That domain is already connected to another BloomWebsite.");
    }
    return await changeDomain(website, auth.shopId, customDomain);
  } catch (error) {
    console.error("Failed to update BloomWebsite domain:", error);
    return NextResponse.json({ error: "Failed to save your website domain." }, { status: 500 });
  }
}

export async function DELETE() {
  try {
    const auth = await getSessionShop();
    if ("response" in auth) return auth.response;
    const website = await BloomWebsite.findOne({ shop: auth.shopId }).select(DOMAIN_FIELDS);
    if (!website) return NextResponse.json({ error: "BloomWebsite not found." }, { status: 404 });
    if (website.domainOperationId) return operationConflict();
    if (!normalizeDomain(website.customDomain)) return domainResponse(website, "", null);
    return await changeDomain(website, auth.shopId, "");
  } catch (error) {
    console.error("Failed to remove BloomWebsite domain:", error);
    return NextResponse.json({ error: "Failed to remove your website domain." }, { status: 500 });
  }
}

export async function POST() {
  try {
    const auth = await getSessionShop();

    if ("response" in auth) {
      return auth.response;
    }

    const website = await BloomWebsite.findOne({
      shop: auth.shopId,
    }).select(
      DOMAIN_FIELDS,
    );

    if (!website) {
      return NextResponse.json(
        { error: "BloomWebsite not found." },
        { status: 404 },
      );
    }

    if (website.domainOperationId) return operationConflict();
    const customDomain = normalizeDomain(website.customDomain);

    if (!customDomain) {
      return NextResponse.json(
        { error: "Save a custom domain before checking verification." },
        { status: 400 },
      );
    }

    const token = await ensureVerificationToken(website, auth.shopId);
    if (!token) return operationConflict();
    const verification = getVerificationRecord(customDomain, token);

    let records: string[][];

    try {
      records = await resolveTxt(verification.name);
    } catch (error) {
      const dnsError = error as NodeJS.ErrnoException;

      if (
        dnsError.code === "ENODATA" ||
        dnsError.code === "ENOTFOUND" ||
        dnsError.code === "ESERVFAIL" ||
        dnsError.code === "ETIMEOUT"
      ) {
        return NextResponse.json(
          {
            error:
              "Bloom cannot see the verification record yet. DNS changes can take time to propagate, so check the record and try again shortly.",
            verified: false,
            verification,
          },
          { status: 409 },
        );
      }

      throw error;
    }

    const values = records.map((record) => record.join(""));
    const matched = values.some((value) => value.trim() === verification.value);

    if (!matched) {
      return NextResponse.json(
        {
          error:
            "A TXT record was found, but it does not match this BloomWebsite's verification value.",
          verified: false,
          verification,
        },
        { status: 409 },
      );
    }

    const verifiedAt = new Date();
    const saved = await BloomWebsite.updateOne(
      domainEvidenceFilter({
        websiteId: website._id.toString(), shopId: auth.shopId, customDomain,
        verificationToken: token, revision: website.domainRevision ?? null,
      }),
      { $set: { domainVerified: true, domainVerifiedAt: verifiedAt } },
    );

    if (saved.matchedCount !== 1) {
      return NextResponse.json({ error: "The domain or verification record changed. Refresh and verify the current domain." }, { status: 409 });
    }

    return NextResponse.json({
      success: true,
      verified: true,
      website: {
        id: website._id.toString(),
        customDomain,
        domainVerified: true,
        domainVerifiedAt: verifiedAt,
        verification,
      },
    });
  } catch (error) {
    console.error("Failed to verify BloomWebsite domain:", error);

    return NextResponse.json(
      { error: "Bloom could not verify your domain right now." },
      { status: 500 },
    );
  }
}
