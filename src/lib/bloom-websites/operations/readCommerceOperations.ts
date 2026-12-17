import type { Model, PipelineStage } from "mongoose";
import Shop from "@/models/Shop";
import BloomWebsite from "@/models/BloomWebsite";
import BloomWebsiteCheckoutAttempt from "@/models/BloomWebsiteCheckoutAttempt";
import BloomWebsiteOrder from "@/models/BloomWebsiteOrder";
import BloomWebsiteInventoryReservation from "@/models/BloomWebsiteInventoryReservation";
import BloomWebsiteCoupon from "@/models/BloomWebsiteCoupon";
import { classifyCouponHold } from "@/lib/bloom-websites/coupons/classifyCouponHold";
import {
  OPERATION_VIEWS, buildOperationPipeline, taskNeedsAttention, safePaymentReference, safeDiagnosticCode,
  type OperationView,
} from "./commerceOperationsPolicy";

const models: Record<OperationView, Model<any>> = {
  payments: BloomWebsiteCheckoutAttempt,
  delivery: BloomWebsiteOrder,
  inventory: BloomWebsiteInventoryReservation,
  coupons: BloomWebsiteCoupon,
};

export type OperationRow = {
  id: string;
  shopId: string;
  websiteId: string;
  shopName: string;
  websiteName: string;
  reference: string;
  extraReference?: string;
  issue: string;
  details: string[];
  attentionAt: string | null;
};

const text = (value: unknown) => typeof value === "string" ? value.trim().slice(0, 160) : "";
const date = (value: unknown) => value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null;
const id = (value: unknown) => value ? String(value) : "";
const label = (value: unknown) => text(value).replaceAll("_", " ") || "Unknown";
const taskNames: Record<string, string> = {
  customer_email: "Customer confirmation",
  florist_email: "Florist notification",
  tfpos: "POS export",
};
const couponFindings: Record<ReturnType<typeof classifyCouponHold>, string> = {
  active_payment_with_provider_id: "Payment still unresolved",
  ambiguous_payment_without_provider_id: "Payment reference missing",
  eligible_for_review_after_failure: "Failed checkout still holds coupon",
  already_committed_needs_review: "Paid checkout still holds coupon",
  missing_checkout_attempt: "Checkout record missing or mismatched",
  mismatched_coupon_snapshot: "Coupon snapshot mismatch",
  validated_or_created_needs_review: "Checkout not finalized",
};

function describe(view: OperationView, row: any, now: Date): OperationRow {
  const base: OperationRow = {
    id: id(row._id), shopId: id(row.shop), websiteId: id(row.website),
    shopName: "", websiteName: "", reference: text(row.attemptId), issue: "",
    details: [], attentionAt: date(row.attentionAt),
  };
  if (view === "payments") {
    const payment = row.payment ?? {};
    const mode = payment.mode === "sandbox" ? "Stripe test / sandbox" : payment.mode === "live" ? "Live" : "Mode unknown (legacy)";
    const amount = Number.isSafeInteger(payment.amountCents) && payment.amountCents >= 0
      ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(payment.amountCents / 100) : null;
    const missing = !text(payment.providerPaymentId);
    base.issue = row.status === "payment_succeeded" || payment.providerStatus === "succeeded"
      ? "Paid checkout not finalized"
      : row.status === "payment_processing" && missing
        ? "Payment reference missing"
        : row.status === "payment_processing" ? "Payment still unresolved" : "Unresolved legacy checkout retention";
    base.extraReference = safePaymentReference(payment.providerPaymentId);
    base.details = [
      [label(payment.provider), mode, amount].filter(Boolean).join(" · "),
      "Checkout: " + label(row.status) + " · Processor: " + label(payment.providerStatus),
      "Inventory: " + label(row.inventory?.status),
      ...(date(row.expiresAt) ? ["Recovery record has an expiry date; review retention."] : []),
      ...(date(payment.lastReferenceRecoveryAt) ? ["Last reference search (UTC): " + date(payment.lastReferenceRecoveryAt)] : []),
      ...(safeDiagnosticCode(row.lastError?.code) ? [safeDiagnosticCode(row.lastError.code)] : []),
    ];
  } else if (view === "delivery") {
    base.reference = text(row.orderNumber) || base.id;
    const tasks = Array.isArray(row.postPaymentDispatch) ? row.postPaymentDispatch.filter((task: any) => taskNeedsAttention(task, now)) : [];
    base.issue = tasks.some((task: any) => task.state === "review") ? "Delivery requires review" : "Delivery waiting or interrupted";
    base.details = tasks.map((task: any) =>
      (taskNames[text(task.key)] || "Unknown delivery task") + ": " + label(task.state) +
      (safeDiagnosticCode(task.code) ? " · " + safeDiagnosticCode(task.code) : ""));
    base.details.push("Order: " + label(row.status));
  } else if (view === "inventory") {
    const linked = row.linkedCheckout?.[0];
    base.issue = !linked ? "Checkout record missing or mismatched" : "Inventory reservation expired";
    base.extraReference = base.id;
    base.details = ["Checkout: " + label(linked?.status),
      ...(date(row.expiresAt) ? ["Current hold expiry (UTC): " + date(row.expiresAt)] : []),
      "Inventory remains held; do not release solely because it is expired."];
  } else {
    const linked = row.linkedCheckout?.[0];
    base.reference = text(row.reservations?.attemptId);
    base.extraReference = base.id;
    base.id += ":" + base.reference;
    const finding = classifyCouponHold({
      couponId: id(row._id),
      attempt: linked ? {
        status: linked.status,
        couponSnapshot: linked.couponSnapshot,
        providerPaymentId: linked.payment?.providerPaymentId,
      } : null,
    });
    base.issue = couponFindings[finding] || "Coupon hold requires review";
    base.details = ["Expired coupon capacity reservation", "Checkout: " + label(linked?.status),
      "Expiry does not establish that payment failed."];
  }
  if (!base.reference) base.reference = base.id;
  return base;
}

/** Caller must independently authorize the current administrator session.
 * Read-only and bounded; DB errors propagate instead of pretending zero findings.
 */
export async function readCommerceOperations(view: OperationView, page: number) {
  const now = new Date();
  const collections = { attempts: BloomWebsiteCheckoutAttempt.collection.name };
  const results = await Promise.all(OPERATION_VIEWS.map(async (category) => {
    const selected = category === view;
    const stages = buildOperationPipeline(category, now, collections, selected ? page : null);
    const result = await models[category].aggregate(stages as unknown as PipelineStage[]).option({ maxTimeMS: 8000 });
    const count = selected ? result[0]?.totals?.[0]?.count : result[0]?.count;
    const rows = selected && Array.isArray(result[0]?.rows) ? result[0].rows.map((row: any) => describe(category, row, now)) as OperationRow[] : [];
    return { category, count: typeof count === "number" ? count : 0, rows };
  }));
  const counts = Object.fromEntries(results.map(result => [result.category, result.count])) as Record<OperationView, number>;
  const rows = results.find(result => result.category === view)?.rows ?? [];
  const shopIds = [...new Set(rows.map(row => row.shopId).filter(value => /^[a-f0-9]{24}$/i.test(value)))];
  const websiteIds = [...new Set(rows.map(row => row.websiteId).filter(value => /^[a-f0-9]{24}$/i.test(value)))];
  const [shops, websites] = await Promise.all([
    Shop.find({ _id: { $in: shopIds } }).select("businessName").maxTimeMS(8000).lean<any[]>(),
    BloomWebsite.find({ _id: { $in: websiteIds } }).select("siteName shop").maxTimeMS(8000).lean<any[]>(),
  ]);
  const shopNames = new Map(shops.map(shop => [id(shop._id), text(shop.businessName)]));
  const siteNames = new Map(websites.map(site => [id(site.shop) + ":" + id(site._id), text(site.siteName)]));
  for (const row of rows) {
    row.shopName = shopNames.get(row.shopId) || "Unknown florist";
    row.websiteName = siteNames.get(row.shopId + ":" + row.websiteId) || "Unknown website";
  }
  return { counts, rows, checkedAt: now.toISOString() };
}
