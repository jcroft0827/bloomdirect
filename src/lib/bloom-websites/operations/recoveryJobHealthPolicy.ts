export const RECOVERY_JOBS = ["commerce_recovery", "webhook_retry"] as const;
export type RecoveryJob = (typeof RECOVERY_JOBS)[number];
export const RECOVERY_JOB_PATHS: Record<RecoveryJob, string> = {
  commerce_recovery: "/api/internal/bloomwebsites/commerce-recovery",
  webhook_retry: "/api/internal/webhooks/retry",
};
export const RUN_RETENTION_SECONDS = 30 * 24 * 60 * 60;
// Both protected routes have a 300-second maxDuration. Allow a second
// five-minute window before labeling a missing finish as interrupted.
export const INTERRUPTED_RUN_MS = 10 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export const METRIC_KEYS = [
  "paymentChecks", "paymentsCompleted", "paymentExceptions", "referenceChecks", "referencesRecovered",
  "referencesUnresolved", "inventoryChecks", "inventoryReleased", "inventoryHeld", "inventoryErrors",
  "deliveryOrdersChecked", "deliveryTasksCompleted", "deliveryTasksReview", "deliveryInterrupted", "deliveryReviewOrders",
  "webhooksSelected", "webhooksClaimed", "webhooksDelivered", "webhooksFailed", "webhooksSkippedInactive",
  "webhooksRequeuedStale", "webhooksDueRemaining",
] as const;
export type MetricKey = (typeof METRIC_KEYS)[number];
export type RecoveryMetric = { key: MetricKey; value: number };
export type RunStatus = "running" | "completed" | "attention" | "failed";
export type RunSummary = {
  status: Exclude<RunStatus, "running">;
  code: "" | "RUN_FAILED" | "SUMMARY_UNAVAILABLE" | "BACKLOG_UNAVAILABLE";
  metrics: RecoveryMetric[];
};

function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" ? value as Record<string, any> : {};
}

export function sanitizeRecoveryMetrics(values: unknown): RecoveryMetric[] {
  if (!Array.isArray(values)) return [];
  const metrics: RecoveryMetric[] = [];
  for (const key of METRIC_KEYS) {
    const entry = values.find(value => value?.key === key);
    if (Number.isSafeInteger(entry?.value) && entry.value >= 0) metrics.push({ key, value: entry.value });
  }
  return metrics;
}

function makeMetrics(values: Partial<Record<MetricKey, unknown>>) {
  return sanitizeRecoveryMetrics(Object.entries(values).map(([key, value]) => ({ key, value })));
}

function number(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

const normalPaymentCodes = new Set(["PAYMENT_NOT_SUCCEEDED", "PAYMENT_FAILED", "PAYMENT_CANCELED"]);

// The worker can reach the end yet find unresolved or failed item-level work.
// Ordinary waiting/canceled/failed card outcomes aren't job failures.
export function summarizeCommerceRun(raw: unknown): RunSummary {
  const result = record(raw);
  if (result.success !== true || !Array.isArray(result.detail) || !result.postPaymentDispatch || !result.inventory || !result.missingReferences || !result.payments) {
    return { status: "attention", code: "SUMMARY_UNAVAILABLE", metrics: [] };
  }
  const payments = record(result.payments), references = record(result.missingReferences);
  const inventory = record(result.inventory), delivery = record(result.postPaymentDispatch);
  const exceptions = result.detail.flatMap((pass: any) => Array.isArray(pass?.payments?.results) ? pass.payments.results : [])
    .filter((entry: any) => entry?.completed !== true && !normalPaymentCodes.has(entry?.code)).length;
  const metrics = makeMetrics({
    paymentChecks: payments.checked, paymentsCompleted: payments.completed, paymentExceptions: exceptions,
    referenceChecks: references.checked, referencesRecovered: references.recovered,
    referencesUnresolved: Math.max(0, number(references.checked) - number(references.recovered)),
    inventoryChecks: inventory.checked, inventoryReleased: inventory.released,
    inventoryHeld: inventory.heldForReview, inventoryErrors: inventory.errors,
    deliveryOrdersChecked: delivery.checked, deliveryTasksCompleted: delivery.completed,
    deliveryTasksReview: delivery.review, deliveryInterrupted: delivery.interrupted,
    deliveryReviewOrders: delivery.ordersRequiringReview,
  });
  // Missing counters cannot be interpreted as a clean run.
  const completeMetrics = metrics.length === 15;
  const attentionKeys: MetricKey[] = ["paymentExceptions", "referencesUnresolved", "inventoryHeld", "inventoryErrors",
    "deliveryTasksReview", "deliveryInterrupted", "deliveryReviewOrders"];
  const attention = !completeMetrics || metrics.some(m => attentionKeys.includes(m.key) && m.value > 0);
  return { status: attention ? "attention" : "completed", code: completeMetrics ? "" : "SUMMARY_UNAVAILABLE", metrics };
}

export function summarizeWebhookRun(raw: unknown): RunSummary {
  const result = record(raw);
  if (result.success !== true || !result.counts) return { status: "attention", code: "SUMMARY_UNAVAILABLE", metrics: [] };
  const counts = record(result.counts);
  const metrics = makeMetrics({
    webhooksSelected: counts.selected, webhooksClaimed: counts.claimed, webhooksDelivered: counts.delivered,
    webhooksFailed: counts.failed, webhooksSkippedInactive: counts.skippedInactive,
    webhooksRequeuedStale: counts.requeuedStale, webhooksDueRemaining: counts.dueRemaining,
  });
  const backlogKnown = metrics.some(m => m.key === "webhooksDueRemaining");
  const baseMetricsKnown = metrics.filter(m => m.key !== "webhooksDueRemaining").length === 6;
  const attention = !baseMetricsKnown || !backlogKnown ||
    metrics.some(m => ["webhooksFailed", "webhooksDueRemaining"].includes(m.key) && m.value > 0);
  return { status: attention ? "attention" : "completed",
    code: !baseMetricsKnown ? "SUMMARY_UNAVAILABLE" : !backlogKnown ? "BACKLOG_UNAVAILABLE" : "", metrics };
}

// Individual run identity ensures concurrent invocations cannot overwrite each
// other's outcome. These builders are also used in the isolated Mongo test.
export function buildRunStart(runId: string, job: RecoveryJob, startedAt: Date) {
  return { filter: { _id: runId }, update: { $setOnInsert: {
    job, status: "running", startedAt, finishedAt: null, code: "", metrics: [],
  } } };
}

export function buildRunFinish(runId: string, job: RecoveryJob, finishedAt: Date, summary: RunSummary) {
  return { filter: { _id: runId, job, status: "running" }, update: { $set: {
    status: summary.status, finishedAt, code: summary.code, metrics: sanitizeRecoveryMetrics(summary.metrics),
  } } };
}

export type RecoveryMonitorStore = {
  start: (job: RecoveryJob, now: Date) => Promise<string | null>;
  finish: (runId: string, job: RecoveryJob, now: Date, summary: RunSummary) => Promise<void>;
};

/** Telemetry is best effort. Never stop or repeat real recovery because a
 * monitoring write failed, and never erase an original recovery exception. */
export async function executeMonitoredRecovery<T>(
  job: RecoveryJob,
  execute: () => Promise<T>,
  summarize: (result: T) => RunSummary,
  store: RecoveryMonitorStore,
): Promise<T> {
  let runId: string | null = null;
  try { runId = await store.start(job, new Date()); } catch { /* No commerce side effect here. */ }
  async function finish(summary: RunSummary) {
    if (!runId) return;
    try { await store.finish(runId, job, new Date(), summary); } catch { /* Do not replace actual job result. */ }
  }
  let result: T;
  try { result = await execute(); }
  catch (error) {
    await finish({ status: "failed", code: "RUN_FAILED", metrics: [] });
    throw error;
  }
  let summary: RunSummary;
  try { summary = summarize(result); }
  catch { summary = { status: "attention", code: "SUMMARY_UNAVAILABLE", metrics: [] }; }
  await finish(summary);
  return result;
}

export type ScheduleInfo = { schedule: string; label: string; overdueAfterMs: number | null };
export function recoverySchedule(entries: unknown, job: RecoveryJob): ScheduleInfo {
  const schedule = Array.isArray(entries) ? entries.find(entry => entry?.path === RECOVERY_JOB_PATHS[job])?.schedule : null;
  if (typeof schedule !== "string") return { schedule: "", label: "Not configured in project", overdueAfterMs: null };
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(schedule);
  if (daily && Number(daily[1]) < 60 && Number(daily[2]) < 24) {
    const time = daily[2].padStart(2, "0") + ":" + daily[1].padStart(2, "0");
    return { schedule, label: "Daily at " + time + " UTC", overdueAfterMs: 26 * 60 * MINUTE_MS };
  }
  const frequent = /^\*\/(\d{1,2}) \* \* \* \*$/.exec(schedule);
  if (frequent && Number(frequent[1]) > 0 && Number(frequent[1]) <= 60) {
    const interval = Number(frequent[1]);
    return { schedule, label: "Every " + interval + " minutes", overdueAfterMs: (interval + 15) * MINUTE_MS };
  }
  return { schedule, label: "Custom schedule", overdueAfterMs: null };
}

export type ObservedRun = { status: RunStatus; startedAt: Date; finishedAt: Date | null };
export type HealthState = RunStatus | "never_observed" | "interrupted" | "overdue" | "unknown";

export function observedRunHealth(run: ObservedRun | null, now: Date, schedule?: ScheduleInfo): HealthState {
  if (!run) return "never_observed";
  if (!(run.startedAt instanceof Date) || !Number.isFinite(run.startedAt.getTime()) ||
      run.startedAt.getTime() > now.getTime()) return "unknown";
  const age = now.getTime() - run.startedAt.getTime();
  if (run.status === "running") return age >= INTERRUPTED_RUN_MS ? "interrupted" : "running";
  if (!["completed", "attention", "failed"].includes(run.status) ||
      !(run.finishedAt instanceof Date) || !Number.isFinite(run.finishedAt.getTime()) ||
      run.finishedAt.getTime() < run.startedAt.getTime() || run.finishedAt.getTime() > now.getTime()) return "unknown";
  if (schedule?.overdueAfterMs != null && age >= schedule.overdueAfterMs) return "overdue";
  return run.status;
}
