// Pure habit-domain streak calculation. No cache, UI, or persistence state.
import { format } from "date-fns/format";
import type {
  ArchivePeriod,
  DayRecord,
  DayStatus,
  Habit,
  RepeatSchedule,
  ScheduleHistoryEntry,
} from "@/types/habit";
import { areRepeatSchedulesEqual, isCompletedDayStatus } from "@/types/habit";
import {
  createHabitScheduleMatcher,
  createScheduleDateFacts,
  createScheduleDateFactsFromDayNumber,
  getEarliestScheduleStartDate,
} from "@/domain/habits/schedule";
import {
  getArchiveDay,
  hasCompletionOnArchiveDay,
  isDateInArchiveHistory,
} from "@/domain/habits/archive-periods";

interface StreakStats {
  current: number;
  best: number;
  total: number;
}

type StreakHabit = Pick<Habit, "id" | "startDate" | "repeatSchedule" | "archiveHistory" | "scheduleHistory">;

function sameEntries<T>(
  left: readonly T[],
  right: readonly T[],
  equal: (first: T, second: T) => boolean,
): boolean {
  return left === right ||
    (left.length === right.length && left.every((entry, index) => equal(entry, right[index])));
}

const EMPTY_SCHEDULE_HISTORY: readonly ScheduleHistoryEntry[] = [];

export function haveSameStreakInputs(
  previousHabit: StreakHabit,
  habit: StreakHabit,
  previousRecords: readonly DayRecord[],
  records: readonly DayRecord[],
): boolean {
  return (previousHabit === habit || (
    previousHabit.id === habit.id &&
    previousHabit.startDate === habit.startDate &&
    areRepeatSchedulesEqual(previousHabit.repeatSchedule, habit.repeatSchedule) &&
    sameEntries(previousHabit.archiveHistory, habit.archiveHistory, (left, right) =>
      left.archivedAt === right.archivedAt &&
      left.restoredAt === right.restoredAt &&
      left.archivedDate === right.archivedDate &&
      left.restoredDate === right.restoredDate) &&
    sameEntries(
      previousHabit.scheduleHistory ?? EMPTY_SCHEDULE_HISTORY,
      habit.scheduleHistory ?? EMPTY_SCHEDULE_HISTORY,
      (left, right) =>
        left.effectiveFrom === right.effectiveFrom &&
        left.startDate === right.startDate &&
        areRepeatSchedulesEqual(left.repeatSchedule, right.repeatSchedule),
    )
  )) && sameEntries(previousRecords, records, (left, right) =>
    left.habitId === right.habitId && left.date === right.date && left.status === right.status);
}

function getCompletedDayNumbers(
  statuses: ReadonlyMap<string, DayStatus>,
  from: string,
  through: string,
): number[] {
  const days: number[] = [];
  for (const [date, status] of statuses) {
    if (date >= from && date <= through && isCompletedDayStatus(status)) {
      days.push(createScheduleDateFacts(date).civilDayNumber);
    }
  }
  return days;
}

/** Counts only the current active segment, stopping at its first break. */
export function calculateCurrentStreak(
  records: readonly DayRecord[],
  schedule: RepeatSchedule,
  startDate: string,
  archiveHistory: ArchivePeriod[],
  scheduleHistory?: ScheduleHistoryEntry[],
  evaluationDate = format(new Date(), "yyyy-MM-dd"),
  evaluationDayIsPending = true,
): number {
  const statuses = new Map(records.map((record) => [record.date, record.status]));
  const firstDate = getEarliestScheduleStartDate(startDate, scheduleHistory);
  let earliestCompletion: string | undefined;
  for (const [date, status] of statuses) {
    if (date >= firstDate && date <= evaluationDate && isCompletedDayStatus(status) &&
      (earliestCompletion == null || date < earliestCompletion)) {
      earliestCompletion = date;
    }
  }
  if (earliestCompletion == null) return 0;
  const firstDay = createScheduleDateFacts(earliestCompletion).civilDayNumber;
  const isScheduled = createHabitScheduleMatcher(schedule, startDate, records, scheduleHistory);
  const lastDay = createScheduleDateFacts(evaluationDate).civilDayNumber;
  let current = 0;
  for (let day = lastDay; day >= firstDay; day -= 1) {
    const facts = createScheduleDateFactsFromDayNumber(day);
    if (isDateInArchiveHistory(facts.date, archiveHistory)) break;
    if (!isScheduled(facts.date, facts)) continue;
    const status = statuses.get(facts.date);
    if (isCompletedDayStatus(status)) current += 1;
    else if (status === "skipped" || (evaluationDayIsPending && day === lastDay && status == null)) continue;
    else break;
  }
  return current;
}

// Calculates current streak, best streak, and total completions.
// Current streak rules:
// - Current streak: count consecutive completed days backward from today where
//   status is done/min/max. Skipped days do not break the streak, but also do not
//   increase it. Stop on failure, unmarked past day, or before startDate.
//   Days where habit is not scheduled are skipped (do not break or contribute).
// - Archive periods end the current streak without counting as a failure.
//   A completion on the archive date closes the previous segment.
//   A restored habit starts a new streak; best keeps the strongest active segment.
// - Best streak: maximum streak ever achieved inside one active segment.
// - Total: count of all done/min/max records.
export function calculateStreakStats(
  records: readonly DayRecord[],
  schedule: RepeatSchedule,
  startDate: string,
  archiveHistory: ArchivePeriod[],
  scheduleHistory?: ScheduleHistoryEntry[],
  evaluationDate = format(new Date(), "yyyy-MM-dd"),
  evaluationDayIsPending = true,
): StreakStats {
  // Build a map of date -> status for quick lookup
  const statusMap = new Map<string, DayStatus>();
  let total = 0;
  for (const r of records) {
    statusMap.set(r.date, r.status);
    if (isCompletedDayStatus(r.status) && getArchiveDay(r.date, archiveHistory) !== "paused") {
      total += 1;
    }
  }

  const firstDate = getEarliestScheduleStartDate(startDate, scheduleHistory);
  const completions = getCompletedDayNumbers(statusMap, firstDate, evaluationDate)
    .sort((left, right) => left - right);
  if (completions.length === 0) return { current: 0, best: 0, total };
  let nextCompletionIndex = 0;
  const lastDay = createScheduleDateFacts(evaluationDate).civilDayNumber;
  const isScheduled = createHabitScheduleMatcher(
    schedule,
    startDate,
    records,
    scheduleHistory
  );
  let best = 0;
  let tempStreak = 0;

  // A single chronological pass calculates both best and current streak.
  // Civil days advance independently of midnight timezone transitions.
  for (let day = completions[0]; day <= lastDay; day += 1) {
    if (tempStreak === 0) {
      // No day without a completion can begin a new streak.
      while (completions[nextCompletionIndex] < day) nextCompletionIndex += 1;
      if (nextCompletionIndex >= completions.length) break;
      day = completions[nextCompletionIndex];
    }
    const facts = createScheduleDateFactsFromDayNumber(day);
    const dateStr = facts.date;
    const status = statusMap.get(dateStr);
    const archiveDay = getArchiveDay(dateStr, archiveHistory);
    if (archiveDay !== "active") {
      if (hasCompletionOnArchiveDay(archiveDay, status) && isScheduled(dateStr, facts)) {
        best = Math.max(best, tempStreak + 1);
      }
      // Do not glue streaks from two active periods across an archive pause.
      tempStreak = 0;
      continue;
    }
    if (!isScheduled(dateStr, facts)) {
      continue;
    }

    if (isCompletedDayStatus(status)) {
      tempStreak++;
      if (tempStreak > best) best = tempStreak;
    } else if (status === "skipped") {
      continue;
    } else if (evaluationDayIsPending && day === lastDay && status == null) {
      // Today is still actionable and does not break the existing streak.
      continue;
    } else {
      tempStreak = 0;
    }

  }

  const current = tempStreak;
  if (current > best) best = current;

  return { current, best, total };
}
