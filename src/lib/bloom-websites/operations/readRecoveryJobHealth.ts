import RecoveryJobRun from "@/models/RecoveryJobRun";
import vercelConfig from "../../../../vercel.json";
import {
  RECOVERY_JOBS, recoverySchedule, observedRunHealth, sanitizeRecoveryMetrics,
  type RecoveryJob, type RecoveryMetric, type HealthState, type RunStatus, type ScheduleInfo,
} from "./recoveryJobHealthPolicy";

export type ObservedRunView = {
  id: string;
  status: RunStatus;
  state: HealthState;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  code: string;
  metrics: RecoveryMetric[];
};

export type RecoveryJobHealthView = {
  job: RecoveryJob;
  schedule: ScheduleInfo;
  state: HealthState;
  latest: ObservedRunView | null;
  lastCompletedAt: string | null;
  lastCleanAt: string | null;
  recent: ObservedRunView[];
};

const date = (value: unknown) => value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null;
const validCodes = ["RUN_FAILED", "SUMMARY_UNAVAILABLE", "BACKLOG_UNAVAILABLE"];

function describeRun(run: any, now: Date): ObservedRunView {
  const startedAt = date(run.startedAt), finishedAt = date(run.finishedAt);
  const durationMs = startedAt && finishedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : null;
  return {
    id: String(run._id),
    status: run.status,
    state: observedRunHealth(run, now),
    startedAt, finishedAt,
    durationMs: durationMs !== null && durationMs >= 0 ? durationMs : null,
    code: validCodes.includes(run.code) ? run.code : "",
    metrics: sanitizeRecoveryMetrics(run.metrics),
  };
}

// Called only after the page's independent current administrator and
// tracked-session authorization. No job invocation or writes here.
export async function readRecoveryJobHealth(): Promise<RecoveryJobHealthView[]> {
  const now = new Date();
  return Promise.all(RECOVERY_JOBS.map(async job => {
    const schedule = recoverySchedule(vercelConfig.crons, job);
    const [runs, completed, clean] = await Promise.all([
      RecoveryJobRun.find({ job }).sort({ startedAt: -1, _id: -1 }).limit(5)
        .select("status startedAt finishedAt code metrics").maxTimeMS(8000).lean<any[]>(),
      RecoveryJobRun.findOne({ job, status: { $in: ["completed", "attention"] } }).sort({ finishedAt: -1 })
        .select("finishedAt").maxTimeMS(8000).lean<any>(),
      RecoveryJobRun.findOne({ job, status: "completed" }).sort({ finishedAt: -1 })
        .select("finishedAt").maxTimeMS(8000).lean<any>(),
    ]);
    const recent = runs.map(run => describeRun(run, now));
    return {
      job, schedule,
      state: observedRunHealth(runs[0] ?? null, now, schedule),
      latest: recent[0] ?? null,
      lastCompletedAt: date(completed?.finishedAt),
      lastCleanAt: date(clean?.finishedAt),
      recent,
    };
  }));
}
