import { format } from "date-fns/format";
import { isCivilDateKey } from "@/domain/dates/civil-date";
import { isCompletedDayStatus, type ArchivePeriod, type DayStatus, type Habit } from "@/types/habit";
import { getEarliestScheduleStartDate } from "@/domain/habits/schedule";

function toFiniteTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    const timestamp = value.getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const timestamp = Number(value);
    return Number.isFinite(timestamp) ? timestamp : null;
  }
  return null;
}

function localDateForTimestamp(timestamp: number): string {
  return format(new Date(timestamp), "yyyy-MM-dd");
}

export function normalizeArchiveHistory(value: unknown): ArchivePeriod[] {
  if (!Array.isArray(value)) return [];

  return value
    .map((item): ArchivePeriod | null => {
      if (typeof item !== "object" || item == null || Array.isArray(item)) {
        return null;
      }
      const record = item as Record<string, unknown>;
      const archivedAt = toFiniteTimestamp(record.archivedAt);
      if (archivedAt == null) return null;
      const restoredAt =
        record.restoredAt == null
          ? null
          : toFiniteTimestamp(record.restoredAt);
      if (record.restoredAt != null && restoredAt == null) return null;
      if (restoredAt != null && restoredAt < archivedAt) return null;
      const archivedDate = isCivilDateKey(record.archivedDate)
        ? record.archivedDate
        : localDateForTimestamp(archivedAt);
      const restoredDate =
        restoredAt == null
          ? null
          : isCivilDateKey(record.restoredDate)
            ? record.restoredDate
            : localDateForTimestamp(restoredAt);
      return { archivedAt, restoredAt, archivedDate, restoredDate };
    })
    .filter((period): period is ArchivePeriod => period != null)
    .sort((a, b) => a.archivedAt - b.archivedAt);
}

export function startHabitArchive(
  history: ArchivePeriod[],
  now: number,
): { archivedAt: number; archiveHistory: ArchivePeriod[] } {
  const normalized = normalizeArchiveHistory(history);
  const existingOpen = normalized.find((period) => period.restoredAt == null);
  if (existingOpen) return { archivedAt: existingOpen.archivedAt, archiveHistory: normalized };
  // The clock can move backwards. Keep the history ordered by instant, while
  // preserving the civil date at which the user actually archived the habit.
  const archivedAt = normalized.reduce(
    (latest, period) => Math.max(latest, period.restoredAt ?? period.archivedAt),
    now,
  );
  return {
    archivedAt,
    archiveHistory: [
      ...normalized,
      { archivedAt, restoredAt: null, archivedDate: localDateForTimestamp(now), restoredDate: null },
    ],
  };
}

/** Capture the visible boundaries of older rows without changing their instants. */
export function captureLegacyArchiveDates(history: ArchivePeriod[]): ArchivePeriod[] {
  if (!Array.isArray(history)) return history;
  let changed = false;
  const captured = history.map((period) => {
    if (period == null || typeof period !== "object") return period;
    const { archivedAt, restoredAt } = period;
    const archivedDate =
      period.archivedDate === undefined &&
      Number.isFinite(archivedAt) &&
      Number.isFinite(new Date(archivedAt).getTime())
        ? localDateForTimestamp(archivedAt)
        : period.archivedDate;
    const restoredDate =
      period.restoredDate === undefined
        ? restoredAt == null
          ? null
          : Number.isFinite(restoredAt) && Number.isFinite(new Date(restoredAt).getTime())
            ? localDateForTimestamp(restoredAt)
            : period.restoredDate
        : period.restoredDate;
    if (archivedDate === period.archivedDate && restoredDate === period.restoredDate) {
      return period;
    }
    changed = true;
    return { ...period, archivedDate, restoredDate };
  });
  return changed ? captured : history;
}

/** Repair old local timestamps for export; calendar intervals are unchanged. */
export function repairArchiveTimeline(history: ArchivePeriod[]): ArchivePeriod[] {
  if (!Array.isArray(history) || history.some((period) =>
    period == null ||
    !Number.isFinite(period.archivedAt) ||
    (period.restoredAt !== null &&
      (!Number.isFinite(period.restoredAt) || period.restoredAt < period.archivedAt))
  )) return history;
  const open = history.filter((period) => period.restoredAt === null);
  // A clock rollback cannot create invalid or multiple open periods.
  if (open.length > 1) return history;
  const closed = history
    .filter((period) => period.restoredAt !== null)
    .sort((left, right) => left.archivedAt - right.archivedAt);
  let lastEnd = Number.NEGATIVE_INFINITY;
  const repaired = [...closed, ...open].map((period) => {
    const archivedAt = Math.max(lastEnd, period.archivedAt);
    const restoredAt =
      period.restoredAt == null ? null : Math.max(archivedAt, period.restoredAt);
    if (restoredAt != null) lastEnd = restoredAt;
    return archivedAt === period.archivedAt && restoredAt === period.restoredAt
      ? period
      : { ...period, archivedAt, restoredAt };
  });
  return history.every((period, index) => repaired[index] === period)
    ? history
    : repaired;
}

export function closeArchivePeriod(
  history: ArchivePeriod[],
  restoredAt: number,
  fallbackArchivedAt?: number | null,
  restoredDate = localDateForTimestamp(restoredAt)
): ArchivePeriod[] {
  const normalized = normalizeArchiveHistory(history);
  const openIndex = normalized.findLastIndex(
    (period) => period.restoredAt == null
  );

  if (openIndex < 0) {
    if (fallbackArchivedAt == null || restoredAt < fallbackArchivedAt) {
      return normalized;
    }
    return [
      ...normalized,
      {
        archivedAt: fallbackArchivedAt,
        restoredAt,
        archivedDate: localDateForTimestamp(fallbackArchivedAt),
        restoredDate,
      },
    ].sort((a, b) => a.archivedAt - b.archivedAt);
  }

  return normalized.map((period, index) =>
    index === openIndex
      ? {
          ...period,
          restoredAt: Math.max(restoredAt, period.archivedAt),
          restoredDate,
        }
      : period
  );
}

type ArchiveDay = "active" | "archive-start" | "paused";

export function getArchiveDay(
  date: string,
  history: readonly ArchivePeriod[],
): ArchiveDay {
  let archived = false;
  for (const period of history) {
    if (!Number.isFinite(period.archivedAt)) continue;
    const archiveDate =
      period.archivedDate ?? localDateForTimestamp(period.archivedAt);
    if (date < archiveDate) continue;
    if (period.restoredAt != null) {
      if (!Number.isFinite(period.restoredAt)) continue;
      const restoreDate =
        period.restoredDate ?? localDateForTimestamp(period.restoredAt);
      if (date >= restoreDate) continue;
    }
    if (date === archiveDate) return "archive-start";
    archived = true;
  }
  return archived ? "paused" : "active";
}

export function hasCompletionOnArchiveDay(
  archiveDay: ArchiveDay,
  status: DayStatus | null | undefined,
): boolean {
  return archiveDay === "archive-start" && isCompletedDayStatus(status);
}

export function isDateInArchiveHistory(
  date: string,
  history: readonly ArchivePeriod[],
): boolean {
  return getArchiveDay(date, history) !== "active";
}

export function isHabitTrackingActiveOnDate(
  habit: Pick<Habit, "startDate" | "archiveHistory" | "scheduleHistory">,
  date: string
): boolean {
  return (
    date >= getEarliestScheduleStartDate(habit.startDate, habit.scheduleHistory) &&
    !isDateInArchiveHistory(date, habit.archiveHistory)
  );
}
