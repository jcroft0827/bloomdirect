import { Activity, AlertTriangle } from "lucide-react";
import type { RecoveryJobHealthView } from "@/lib/bloom-websites/operations/readRecoveryJobHealth";
import type { HealthState, MetricKey } from "@/lib/bloom-websites/operations/recoveryJobHealthPolicy";

const jobs = {
  commerce_recovery: "BloomWebsites recovery",
  webhook_retry: "GetBloomDirect webhook retries",
} as const;

const states: Record<HealthState, { label: string; theme: string }> = {
  completed: { label: "Completed", theme: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" },
  attention: { label: "Completed · attention", theme: "border-amber-500/30 bg-amber-500/10 text-amber-300" },
  failed: { label: "Failed", theme: "border-red-500/30 bg-red-500/10 text-red-300" },
  running: { label: "Running", theme: "border-violet-500/30 bg-violet-500/10 text-violet-300" },
  interrupted: { label: "No finish recorded", theme: "border-red-500/30 bg-red-500/10 text-red-300" },
  overdue: { label: "Overdue", theme: "border-amber-500/30 bg-amber-500/10 text-amber-300" },
  never_observed: { label: "Not yet observed", theme: "border-slate-500/30 bg-slate-500/10 text-slate-300" },
  unknown: { label: "Unknown", theme: "border-slate-500/30 bg-slate-500/10 text-slate-300" },
};

const metricLabels: Record<MetricKey, string> = {
  paymentChecks: "Payment checks", paymentsCompleted: "Payments finalized", paymentExceptions: "Payment exceptions",
  referenceChecks: "Reference checks", referencesRecovered: "References recovered", referencesUnresolved: "Unresolved reference checks",
  inventoryChecks: "Inventory checks", inventoryReleased: "Inventory released", inventoryHeld: "Held for review", inventoryErrors: "Inventory errors",
  deliveryOrdersChecked: "Delivery orders checked", deliveryTasksCompleted: "Delivery tasks completed",
  deliveryTasksReview: "Delivery tasks flagged", deliveryInterrupted: "Interrupted delivery tasks", deliveryReviewOrders: "Orders with delivery review",
  webhooksSelected: "Retry records selected", webhooksClaimed: "Retry records claimed", webhooksDelivered: "Delivered",
  webhooksFailed: "Failed retries", webhooksSkippedInactive: "Inactive access skipped", webhooksRequeuedStale: "Stale records requeued",
  webhooksDueRemaining: "Due retries remaining",
};
const importantMetrics: Record<MetricKey, boolean> = {
  paymentChecks: false, paymentsCompleted: false, paymentExceptions: true,
  referenceChecks: false, referencesRecovered: false, referencesUnresolved: true,
  inventoryChecks: false, inventoryReleased: false, inventoryHeld: true, inventoryErrors: true,
  deliveryOrdersChecked: false, deliveryTasksCompleted: false, deliveryTasksReview: true, deliveryInterrupted: true, deliveryReviewOrders: true,
  webhooksSelected: false, webhooksClaimed: false, webhooksDelivered: false, webhooksFailed: true, webhooksSkippedInactive: false,
  webhooksRequeuedStale: false, webhooksDueRemaining: true,
};
const formatDate = (date: string | null) => date
  ? new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" }).format(new Date(date)) + " ET"
  : "Not recorded";
const duration = (ms: number | null) => ms === null ? "—" : ms < 1000 ? "< 1s" : (ms / 1000).toFixed(1) + "s";

function StateBadge({ state }: { state: HealthState }) {
  const style = states[state];
  return <span className={`inline-flex w-fit rounded-md border px-2 py-1 text-xs font-semibold ${style.theme}`}>{style.label}</span>;
}

export default function RecoveryJobHealth({ health }: { health: RecoveryJobHealthView[] | null }) {
  return (
    <section aria-labelledby="recovery-health-heading" className="space-y-3">
      <div className="flex items-center gap-2">
        <Activity className="h-5 w-5 text-violet-400" />
        <h2 id="recovery-health-heading" className="text-lg font-semibold text-white">Recovery job health</h2>
      </div>
      {!health ? (
        <div role="alert" className="flex gap-3 rounded-xl border border-amber-500/20 bg-amber-500/10 p-4 text-sm text-amber-100">
          <AlertTriangle className="h-5 w-5 shrink-0" /> Recovery monitoring data is unavailable. Refresh to try again; job health is unknown.
        </div>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {health.map(item => (
            <article key={item.job} className="overflow-hidden rounded-xl border border-white/10 bg-white/[0.03]">
              <div className="space-y-3 border-b border-white/10 p-4 sm:p-5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h3 className="font-semibold text-white">{jobs[item.job]}</h3>
                    <p className="mt-1 text-xs text-slate-400">Project schedule: {item.schedule.label}</p>
                  </div>
                  <StateBadge state={item.state} />
                </div>
                <dl className="grid gap-3 sm:grid-cols-2">
                  <div><dt className="text-xs text-slate-400">Last observed start</dt><dd className="mt-1 text-sm text-slate-200">{formatDate(item.latest?.startedAt ?? null)}</dd></div>
                  <div><dt className="text-xs text-slate-400">Last completed execution</dt><dd className="mt-1 text-sm text-slate-200">{formatDate(item.lastCompletedAt)}</dd></div>
                  <div><dt className="text-xs text-slate-400">Last completed without flags</dt><dd className="mt-1 text-sm text-slate-200">{formatDate(item.lastCleanAt)}</dd></div>
                  <div><dt className="text-xs text-slate-400">Latest duration</dt><dd className="mt-1 text-sm text-slate-200">{duration(item.latest?.durationMs ?? null)}</dd></div>
                </dl>
                {item.state === "overdue" && <p className="text-xs leading-relaxed text-amber-300">No recent invocation recorded within the configured schedule and grace period.</p>}
                {item.state === "interrupted" && <p className="text-xs leading-relaxed text-red-300">The last run started over 10 minutes ago with no recorded finish. Check deployment logs; this is not proof that an individual delivery failed.</p>}
                {item.state === "never_observed" && <p className="text-xs leading-relaxed text-slate-400">No invocation recorded in this database within the retained history.</p>}
                {item.latest?.code === "BACKLOG_UNAVAILABLE" && <p className="text-xs text-amber-300">Due retry count unavailable.</p>}
                {item.latest?.code === "SUMMARY_UNAVAILABLE" && <p className="text-xs text-amber-300">Some run metrics were not recorded.</p>}
                {item.latest?.code === "RUN_FAILED" && <p className="text-xs text-red-300">The job threw an error. Check protected server logs for details.</p>}
              </div>
              {item.latest && item.latest.metrics.length > 0 && (
                <details className="border-b border-white/10 p-4 sm:p-5">
                  <summary className="cursor-pointer text-sm font-medium text-slate-200">Latest run counters</summary>
                  <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
                    {item.latest.metrics.map(metric => (
                      <div key={metric.key}>
                        <dt className="text-xs leading-snug text-slate-400">{metricLabels[metric.key]}</dt>
                        <dd className={`mt-1 text-lg font-semibold tabular-nums ${importantMetrics[metric.key] && metric.value > 0 ? "text-amber-300" : "text-white"}`}>{metric.value.toLocaleString("en-US")}</dd>
                      </div>
                    ))}
                  </dl>
                </details>
              )}
              <details className="p-4 sm:p-5">
                <summary className="cursor-pointer text-sm font-medium text-slate-200">Recent invocations ({item.recent.length})</summary>
                {item.recent.length === 0 ? <p className="mt-3 text-sm text-slate-500">No run history yet.</p> : (
                  <ul className="mt-2 divide-y divide-white/10">
                    {item.recent.map(run => (
                      <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                        <div><p className="text-xs text-slate-200">{formatDate(run.startedAt)}</p><p className="mt-0.5 text-xs text-slate-500">{duration(run.durationMs)}</p></div>
                        <StateBadge state={run.state} />
                      </li>
                    ))}
                  </ul>
                )}
              </details>
            </article>
          ))}
        </div>
      )}
      <p className="text-xs leading-relaxed text-slate-500">Observed invocations include manual protected requests; schedule is from the project configuration, not a scheduler status check. Monitoring history is retained for about 30 days. Counters are observations (some records may be checked more than once), not unique affected orders. A completed run is not proof that every outstanding record or external provider is healthy.</p>
    </section>
  );
}
