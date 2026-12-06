import type { DayRecord, Habit } from "@/types/habit";
import { calculateStreakStats, haveSameStreakInputs } from "@/domain/habits/streak";

export type CachedStreakStats = ReturnType<typeof calculateStreakStats>;

interface StreakCacheEntry {
  habit: Habit;
  records: readonly DayRecord[];
  evaluationDate: string;
  stats: CachedStreakStats;
}

export const DEFAULT_STREAK_CACHE_CAPACITY = 64;
let capacity = DEFAULT_STREAK_CACHE_CAPACITY;
const streakCache = new Map<number, StreakCacheEntry>();

export function retainStreakStatsForHabits(habits: readonly Habit[]): void {
  const liveIds = new Set(habits.map((habit) => habit.id));
  // Retain at most one prepared day per live habit. The default bound also
  // covers direct detail visits before statistics has established a source.
  capacity = Math.max(DEFAULT_STREAK_CACHE_CAPACITY, liveIds.size);
  for (const id of streakCache.keys()) {
    if (!liveIds.has(id)) streakCache.delete(id);
  }
}

function entryMatches(
  entry: StreakCacheEntry,
  habit: Habit,
  records: readonly DayRecord[],
  evaluationDate: string,
): boolean {
  return (
    entry.evaluationDate === evaluationDate &&
    haveSameStreakInputs(entry.habit, habit, entry.records, records)
  );
}

/** Pure render-safe lookup. A miss never calculates or mutates cache state. */
export function peekStreakStats(
  habit: Habit,
  records: readonly DayRecord[],
  evaluationDate: string,
): CachedStreakStats | null {
  const entry = streakCache.get(habit.id);
  return entry && entryMatches(entry, habit, records, evaluationDate)
    ? entry.stats
    : null;
}

/** Calculates and stores one exact domain revision outside React render. */
export function prepareStreakStats(
  habit: Habit,
  records: readonly DayRecord[],
  evaluationDate: string,
): { stats: CachedStreakStats; cacheHit: boolean } {
  const key = habit.id;
  const existing = streakCache.get(key);
  if (existing && entryMatches(existing, habit, records, evaluationDate)) {
    streakCache.delete(key);
    streakCache.set(key, existing);
    return { stats: existing.stats, cacheHit: true };
  }

  const stats = calculateStreakStats(
    records,
    habit.repeatSchedule,
    habit.startDate,
    habit.archiveHistory,
    habit.scheduleHistory,
    evaluationDate,
  );
  rememberStreakStats(habit, records, evaluationDate, stats);
  return { stats, cacheHit: false };
}

export function rememberStreakStats(
  habit: Habit,
  records: readonly DayRecord[],
  evaluationDate: string,
  stats: CachedStreakStats,
): void {
  const key = habit.id;
  streakCache.delete(key);
  streakCache.set(key, { habit, records, evaluationDate, stats });
  while (streakCache.size > capacity) {
    const oldestKey = streakCache.keys().next().value;
    if (oldestKey == null) break;
    streakCache.delete(oldestKey);
  }
}

export function resetStreakCacheForAudit(): void {
  streakCache.clear();
  capacity = DEFAULT_STREAK_CACHE_CAPACITY;
}

export function getStreakCacheSizeForAudit(): number {
  return streakCache.size;
}
