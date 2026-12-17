import { recoverBloomWebsitePaidOrderDispatches } from "@/lib/bloom-websites/orders/dispatchBloomWebsitePaidOrder";
import { reconcileBloomWebsitePaymentAttempts } from "./reconcileBloomWebsitePaymentAttempts";
import { recoverExpiredBloomWebsiteInventoryReservations } from "./recoverExpiredBloomWebsiteInventoryReservations";

export async function runBloomWebsiteCommerceRecovery({
  passes = 3,
  batchSize = 25,
}: {
  passes?: number;
  batchSize?: number;
} = {}) {
  const safePasses = Math.max(1, Math.min(5, Math.round(passes)));
  const safeBatchSize = Math.max(
    1,
    Math.min(100, Math.round(batchSize)),
  );

  const startedAt = new Date();
  const passResults = [];

  for (let index = 0; index < safePasses; index += 1) {
    /*
     * Money recovery always runs before inventory expiry cleanup. If Stripe
     * succeeded while the browser disappeared, Bloom must commit that paid
     * order before considering any reservation old enough to release.
     */
    const payments = await reconcileBloomWebsitePaymentAttempts({
      limit: safeBatchSize,
    });

    const inventory =
      await recoverExpiredBloomWebsiteInventoryReservations({
        limit: safeBatchSize,
      });

    passResults.push({
      pass: index + 1,
      payments,
      inventory,
    });

    if (payments.checked === 0 && payments.missingReferences.checked === 0 && inventory.checked === 0) {
      break;
    }
  }

  // Bound external work separately; pending tasks do not require a surviving checkout.
  const postPaymentDispatch = await recoverBloomWebsitePaidOrderDispatches();

  const paymentResults = passResults.flatMap(
    (pass) => pass.payments.results,
  );
  const inventoryResults = passResults.flatMap(
    (pass) => pass.inventory.results,
  );

  return {
    success: true,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    passes: passResults.length,
    postPaymentDispatch,
    payments: {
      checked: paymentResults.length,
      completed: paymentResults.filter(
        (result) => result.completed === true,
      ).length,
      retryableFailures: paymentResults.filter(
        (result) => result.retryable === true,
      ).length,
    },
    missingReferences: {
      checked: passResults.reduce((sum, pass) => sum + pass.payments.missingReferences.checked, 0),
      recovered: passResults.reduce((sum, pass) => sum + pass.payments.missingReferences.recovered, 0),
    },
    inventory: {
      checked: inventoryResults.length,
      released: inventoryResults.filter((result) =>
        String(result.action || "").startsWith("released"),
      ).length,
      canceledExpiredPayments: inventoryResults.filter(
        (result) => result.action === "canceled_expired_payment",
      ).length,
      extendedProcessingPayments: inventoryResults.filter(
        (result) => result.action === "extended_processing_payment",
      ).length,
      heldForReview: inventoryResults.filter(result => result.action === "held_for_payment_review" || result.action === "held_orphan_for_review").length,
      errors: inventoryResults.filter(
        (result) => result.action === "error",
      ).length,
    },
    detail: passResults,
  };
}
