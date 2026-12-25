import type { SyncTriggerSourceType } from "./baseTypes";
import type { TransItemType } from "./i18n";
import type { SyncPhase, SyncProgress, SyncStep } from "./sync/types";

/** The sync in progress, as the status bar, the notice and the dialog show it. */
export interface RunningSync {
  source: SyncTriggerSourceType;
  startedAtMs: number;
  phase: SyncPhase;
  step?: SyncStep;
  progress?: SyncProgress;
  stopping: boolean;
  /** No new file is started; those in progress are finished. */
  stop: () => void;
}

export const progressOf = (
  t: (x: TransItemType, vars?: Record<string, string>) => string,
  run: RunningSync
): { text: string; done?: number; total?: number } => {
  if (run.stopping) {
    return { text: t("syncrun_phase_stopping") };
  }
  const { phase, step } = run;
  const text = t(`syncrun_phase_${phase}` as TransItemType);
  if (phase === "listing" && step?.phase === "listing") {
    return {
      text: t("syncrun_progress_listing", {
        text,
        local: step.local.toLocaleString(),
        remote: step.remote.toLocaleString(),
      }),
    };
  }
  const now =
    phase === "executing"
      ? run.progress
      : phase === "probing" && step?.phase === "probing"
        ? step
        : undefined;
  if (now === undefined) {
    return { text };
  }
  const { done, total } = now;
  return {
    text: t("syncrun_progress", {
      text,
      done: done.toLocaleString(),
      total: total.toLocaleString(),
    }),
    done,
    total,
  };
};
