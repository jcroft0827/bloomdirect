export const DOMAIN_OPERATION_MESSAGE = "A domain change is in progress or needs review. Refresh shortly. If the message persists, contact Bloom support.";

export type DomainSnapshot = {
  websiteId: string;
  shopId: string;
  customDomain: string;
  verificationToken: string;
  revision?: string | null;
};

// Missing legacy fields and empty defaults are equivalent only when the
// observed value was empty. A new ownership token or revision never matches.
function emptyOrExact(value: string) {
  return value || { $in: ["", null] };
}

export function unlockedDomainFilter(input: DomainSnapshot) {
  return {
    _id: input.websiteId,
    shop: input.shopId,
    customDomain: emptyOrExact(input.customDomain),
    domainVerificationToken: emptyOrExact(input.verificationToken),
    domainRevision: input.revision ?? null,
    domainOperationId: null,
  };
}

export function buildDomainOperationClaim(input: DomainSnapshot, operationId: string, kind: "replace" | "remove" | "attach", startedAt: Date) {
  return {
    filter: {
      ...unlockedDomainFilter(input),
      ...(kind === "attach" ? { domainVerified: true } : { status: { $in: ["preview", "paused"] } }),
    },
    update: { $set: {
      domainRevision: operationId,
      domainOperationId: operationId,
      domainOperationKind: kind,
      domainOperationStartedAt: startedAt,
      domainRoutingReady: false,
      domainRoutingVerifiedAt: null,
    } },
  };
}

export function claimedDomainFilter(input: DomainSnapshot, operationId: string) {
  return {
    ...unlockedDomainFilter(input),
    domainRevision: operationId,
    domainOperationId: operationId,
  };
}

export function finishDomainOperation(fields: Record<string, unknown> = {}) {
  return { $set: { ...fields, domainOperationId: null, domainOperationKind: null, domainOperationStartedAt: null } };
}

/** Keep release eligibility separate from registration and customer billing. */
export function hasPublishedHistory(publishedAt: unknown): publishedAt is Date {
  return publishedAt instanceof Date && Number.isFinite(publishedAt.getTime()) && publishedAt.getTime() > 0;
}

export function stripeLaunchPaymentsReady(provider: unknown, merchantReady: boolean) {
  return provider === "stripe" && merchantReady;
}

/** Bind a verified ownership/routing observation to the exact hostname/token
 * pair that was checked, not merely the website ID. */
export function domainEvidenceFilter(input: { websiteId: string; shopId: string; customDomain: string; verificationToken: string; revision?: string | null }) {
  return unlockedDomainFilter(input);
}

export function buildLaunchCommitFilter(input: {
  websiteId: string;
  shopId: string;
  action: "publish" | "resume";
  publishedAt: Date | null | undefined;
  customDomain: string;
  verificationToken: string;
  routingVerifiedAt: Date;
  revision?: string | null;
}) {
  if (input.action === "resume" && !hasPublishedHistory(input.publishedAt)) return null;
  if (!input.customDomain || !input.verificationToken) return null;
  return {
    ...domainEvidenceFilter(input),
    status: input.action === "publish" ? "preview" : "paused",
    publishedAt: input.publishedAt ?? null,
    domainVerified: true,
    domainRoutingReady: true,
    domainRoutingVerifiedAt: input.routingVerifiedAt,
    "paymentSettings.enabled": true,
    "paymentSettings.provider": "stripe",
    "billing.status": { $in: ["active", "trialing", "past_due"] },
  };
}
