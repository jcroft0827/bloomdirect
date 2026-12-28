import { Types } from "mongoose";
import { connectToDB } from "@/lib/mongoose";
import RecoveryJobRun from "@/models/RecoveryJobRun";
import {
  buildRunStart, buildRunFinish, executeMonitoredRecovery,
  type RecoveryJob, type RecoveryMonitorStore, type RunSummary,
} from "./recoveryJobHealthPolicy";

const store: RecoveryMonitorStore = {
  async start(job, now) {
    try {
      await connectToDB();
      const runId = new Types.ObjectId().toString();
      const write = buildRunStart(runId, job, now);
      const result = await RecoveryJobRun.updateOne(write.filter, write.update, {
        upsert: true, runValidators: true, maxTimeMS: 3000,
      });
      return result.upsertedCount === 1 ? runId : null;
    } catch {
      console.error("Recovery job monitoring start unavailable:", job);
      return null;
    }
  },
  async finish(runId, job, now, summary) {
    try {
      const write = buildRunFinish(runId, job, now, summary);
      const result = await RecoveryJobRun.updateOne(write.filter, write.update, {
        runValidators: true, maxTimeMS: 3000,
      });
      if (result.modifiedCount !== 1) console.error("Recovery job monitoring finish not recorded:", job);
    } catch {
      console.error("Recovery job monitoring finish unavailable:", job);
    }
  },
};

export function monitorRecoveryJob<T>(job: RecoveryJob, execute: () => Promise<T>, summarize: (result: T) => RunSummary) {
  return executeMonitoredRecovery(job, execute, summarize, store);
}
