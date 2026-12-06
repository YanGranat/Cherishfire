import { isCompletedDayStatus, type DayStatus } from "@/types/habit";

export interface PeriodProgress {
  completed: number;
  planned: number;
  occurrences: number;
  percentageLabel: string;
}

export function getCompletedPercentage(completed: number, planned: number): number {
  if (planned === 0 || completed === 0) return 0;
  if (completed >= planned) return 100;
  const exactPercentage = (completed / planned) * 100;
  // An incomplete period must never look fully complete after rounding.
  return exactPercentage < 1 ? exactPercentage : Math.min(99, Math.round(exactPercentage));
}

export function formatCompletedPercentage(percentage: number): string {
  return percentage > 0 && percentage < 1 ? "<1" : String(percentage);
}

function formatPercentage(completed: number, planned: number, occurrences: number): string {
  if (planned === 0 && occurrences > 0) return "—";
  return formatCompletedPercentage(getCompletedPercentage(completed, planned));
}

export function calculatePeriodProgress(
  scheduledStatuses: readonly (DayStatus | null | undefined)[],
): PeriodProgress {
  let planned = 0;
  let completed = 0;

  for (const status of scheduledStatuses) {
    // A skip cancels this particular obligation instead of counting as missed.
    if (status === "skipped") continue;

    planned += 1;
    if (isCompletedDayStatus(status)) completed += 1;
  }

  return {
    completed,
    planned,
    occurrences: scheduledStatuses.length,
    percentageLabel: formatPercentage(
      completed,
      planned,
      scheduledStatuses.length,
    ),
  };
}
