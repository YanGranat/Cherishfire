import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { Habit } from "../src/types/habit";
import { DeferredReminderWorkCoordinator } from "../src/application/reminders/deferred-reminder-work-coordinator";
import {
  createReminderService,
  type ReminderService,
} from "../src/application/reminders/reminder-service";
import type {
  ReminderDayRecordReadPort,
  ReminderDeferredWorkHandle,
  ReminderNotificationPort,
  ReminderPermissionStatus,
  ScheduledHabitReminder,
} from "../src/application/reminders/reminder-ports";
import { ReminderReplacementGate } from "../src/application/reminders/reminder-replacement-gate";
import { createReminderSnapshotReader } from "../src/application/reminders/reminder-snapshot";
import { loadSourceCallableForAudit } from "./fixtures/load-source-callable-for-audit";
import { SETTINGS_KEYS } from "../src/types/settings";
import {
  buildUpcomingReminderDates,
  REMINDER_MAX_PER_HABIT,
} from "../src/domain/reminders/reminder-schedule";
import { buildReminderSyncSignature } from "../src/domain/reminders/reminder-sync-signature";
import { removeReminderTimeIntent } from "../src/domain/reminders/reminder-time";
import {
  createReminderNotificationAdapter,
  ANDROID_PENDING_REMINDER_LIMIT,
  IOS_PENDING_REMINDER_LIMIT,
  type ReminderNotificationsNativeModule,
} from "../src/platform/notifications/reminder-notification-adapter-core";
import {
  createReminderSchedulingJournal,
  type ReminderSchedulingJournal,
} from "../src/platform/notifications/reminder-scheduling-journal";
import {
  createReminderPermissionStatusStore,
  withReminderPermissionStatusRefresh,
} from "../src/application/reminders/reminder-permission-status";

const projectRoot = resolve(import.meta.dirname, "..");

function readProjectFile(relativePath: string): string {
  return readFileSync(resolve(projectRoot, relativePath), "utf8");
}

function sourceSection(
  source: string,
  startMarker: string,
  endMarker: string,
): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0, `missing source marker: ${startMarker}`);
  assert.ok(end > start, `missing source marker: ${endMarker}`);
  return source.slice(start, end);
}

const reminderScreenSource = readProjectFile(
  "src/features/habit-form/components/ReminderScreen.tsx",
);
const reminderPermissionServiceSource = readProjectFile(
  "src/application/reminders/reminder-service.ts",
);
const habitStoreSource = readProjectFile("src/stores/habit-store.ts");
const explicitPermissionBranchSource = sourceSection(
  reminderPermissionServiceSource,
  "let explicitPermissionGranted: boolean | null = null;",
  "const granted =",
);
assert.equal(
  [
    ...reminderPermissionServiceSource.matchAll(
      /notifications\.requestPermission\(\)/g,
    ),
  ].length,
  1,
  "only the explicit full-sync intent may request notification permission",
);
assert.match(
  explicitPermissionBranchSource,
  /if \(request\.requestPermission\)[\s\S]*notifications\.requestPermission\(\)/,
  "the native permission sheet must remain guarded by an explicit reminder intent",
);
assert.match(
  explicitPermissionBranchSource,
  /if \(request\.requestPermission\)[\s\S]*settledPermissionRequestRevision = Math\.max\([\s\S]*notifications\.requestPermission\(\)/,
  "one-shot prompt authority must be consumed before the fallible native permission boundary",
);
assert.match(
  habitStoreSource,
  /scheduleHabitRemindersSync\(nextHabits, \{[\s\S]{0,100}requestPermission: input\.reminderEnabled === true/,
  "habit creation may request permission only when that new habit explicitly enables reminders",
);
assert.match(
  habitStoreSource,
  /const requestsReminderPermission =\s*input\.reminderEnabled === true && !reminderEnabledBeforeUpdate/,
  "habit updates may request permission only for an actual disabled-to-enabled transition",
);
assert.doesNotMatch(
  habitStoreSource,
  /requestPermission:\s*true/,
  "background habit mutations must never hard-code a permission prompt",
);
const androidTimePickerSource = sourceSection(
  reminderScreenSource,
  "const openAndroidTimePicker",
  "const updateTimeAtIndex",
);
assert.match(
  androidTimePickerSource,
  /interface AndroidReminderPickerSession|AndroidReminderPickerSession/,
  "the Android time picker must have an explicit generation-owned session",
);
assert.match(
  androidTimePickerSource,
  /const consumeCurrentPickerSession =[\s\S]{0,1200}mountedRef\.current[\s\S]{0,160}visibleRef\.current[\s\S]{0,300}currentSession\?\.generation === pickerSession\.generation[\s\S]{0,300}committedSessionKeyRef\.current === pickerSession\.ownerSessionKey/,
  "late Android picker callbacks must be rejected after unmount, hide, replacement, or editor-session change",
);
assert.match(
  androidTimePickerSource,
  /onError: handleOpenError/,
  "datetimepicker 8.4.4 reports asynchronous native open failures only through onError",
);
assert.ok(
  androidTimePickerSource.indexOf("consumeCurrentPickerSession(") <
    androidTimePickerSource.indexOf('if (event.type === "dismissed")'),
  "the Android generation guard must run before cancel/no-value/product callbacks",
);
assert.match(
  reminderScreenSource,
  /React\.useLayoutEffect\(\(\) => \{\s*mountedRef\.current = true;[\s\S]{0,220}mountedRef\.current = false;[\s\S]{0,120}invalidateAndroidPickerSession\(\)/,
  "unmounting the reminder editor must revoke and dismiss an active native picker",
);
assert.match(
  reminderScreenSource,
  /React\.useLayoutEffect\(\(\) => \{\s*visibleRef\.current = visible;[\s\S]{0,180}if \(!visible\) \{[\s\S]{0,100}invalidateAndroidPickerSession\(\)[\s\S]{0,100}invalidateIOSPickerSession\(\)/,
  "closing or unmounting the reminder editor must dismiss an active native picker",
);
function makeHabit(overrides: Partial<Habit> = {}): Habit {
  return {
    id: 1,
    name: "Water",
    description: null,
    descriptionVisible: true,
    repeatSchedule: { type: "daily" },
    scheduleHistory: [
      {
        effectiveFrom: "2026-08-01",
        startDate: "2026-08-01",
        repeatSchedule: { type: "daily" },
      },
    ],
    startDate: "2026-08-01",
    reminderEnabled: true,
    reminderTime: "08:00",
    displayOrder: 0,
    isArchived: false,
    archivedAt: null,
    archiveHistory: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const reminderHabit = makeHabit();
const baseSignature = buildReminderSyncSignature([reminderHabit], true);

const firstRapidRemoval = removeReminderTimeIntent(
  ["08:00", "12:00", "18:00"],
  "08:00",
);
assert.deepEqual(firstRapidRemoval, {
  times: ["12:00", "18:00"],
  removedIndex: 0,
});
const duplicateRapidRemoval = removeReminderTimeIntent(
  firstRapidRemoval.times,
  "08:00",
);
assert.strictEqual(duplicateRapidRemoval.times, firstRapidRemoval.times);
assert.equal(duplicateRapidRemoval.removedIndex, null);
assert.deepEqual(
  removeReminderTimeIntent(firstRapidRemoval.times, "12:00").times,
  ["18:00"],
  "two distinct rapid row intents must remove their named rows, not shifted indices",
);

assert.equal(
  buildReminderSyncSignature(
    [
      {
        ...reminderHabit,
        description: "Unrelated edit",
        descriptionVisible: false,
        displayOrder: 8,
        updatedAt: 999,
      },
      makeHabit({
        id: 2,
        name: "No reminder",
        reminderEnabled: false,
        reminderTime: null,
      }),
    ],
    true,
  ),
  baseSignature,
  "unrelated habit fields and non-reminder habits must not reschedule notifications",
);

assert.notEqual(
  buildReminderSyncSignature([{ ...reminderHabit, name: "Drink water" }], true),
  baseSignature,
  "renaming a reminded habit must refresh notification text",
);
assert.notEqual(
  buildReminderSyncSignature(
    [{ ...reminderHabit, reminderTime: "09:30" }],
    true,
  ),
  baseSignature,
  "changing reminder time must reschedule notifications",
);
assert.notEqual(
  buildReminderSyncSignature(
    [{ ...reminderHabit, repeatSchedule: { type: "weekdays", days: [1, 3] } }],
    true,
  ),
  baseSignature,
  "changing the active repeat schedule must reschedule notifications",
);
assert.notEqual(
  buildReminderSyncSignature(
    [
      {
        ...reminderHabit,
        scheduleHistory: [
          ...(reminderHabit.scheduleHistory ?? []),
          {
            effectiveFrom: "2026-08-20",
            startDate: "2026-08-01",
            repeatSchedule: { type: "interval", every: 2 },
          },
        ],
      },
    ],
    true,
  ),
  baseSignature,
  "schedule history must participate in upcoming reminder dates",
);
assert.notEqual(
  buildReminderSyncSignature([{ ...reminderHabit, isArchived: true }], true),
  baseSignature,
  "archiving a reminded habit must cancel its notifications",
);
assert.equal(
  buildReminderSyncSignature([reminderHabit], false),
  buildReminderSyncSignature(
    [makeHabit({ id: 99, reminderTime: "22:00" })],
    false,
  ),
  "habit edits while the master switch is off must not trigger repeated cancellation",
);
assert.equal(
  buildReminderSyncSignature([makeHabit({ id: 2 }), reminderHabit], true),
  buildReminderSyncSignature([reminderHabit, makeHabit({ id: 2 })], true),
  "habit ordering must not affect the reminder signature",
);

function auditReminderScheduleDates(): void {
  const now = new Date(2026, 7, 29, 7, 30, 0, 0);
  const dates = buildUpcomingReminderDates(
    makeHabit({ reminderTime: '["08:00","09:30"]' }),
    [{ date: "2026-08-30", status: "done" }],
    now,
  );

  assert.equal(
    dates.length,
    60,
    "the inclusive 30-day lookahead must skip completed dates without moving its end date",
  );
  assert.deepEqual(
    [dates[0]?.getHours(), dates[0]?.getMinutes()],
    [8, 0],
    "reminder hours must remain local-time wall-clock values",
  );
  assert.deepEqual(
    [dates[1]?.getHours(), dates[1]?.getMinutes()],
    [9, 30],
    "multiple reminder times must preserve their encoded order",
  );
  assert.equal(
    dates.some(
      (date) =>
        date.getFullYear() === 2026 &&
        date.getMonth() === 7 &&
        date.getDate() === 30,
    ),
    false,
    "a completed scheduled day must not retain a native reminder",
  );

  for (const status of [
    "done",
    "minimum",
    "maximum",
    "skipped",
    "failure",
  ] as const) {
    const handledDates = buildUpcomingReminderDates(
      makeHabit({ reminderTime: '["08:00"]' }),
      [{ date: "2026-08-30", status }],
      now,
    );
    assert.equal(
      handledDates.some(
        (date) =>
          date.getFullYear() === 2026 &&
          date.getMonth() === 7 &&
          date.getDate() === 30,
      ),
      false,
      `${status} must suppress every remaining reminder for the handled date`,
    );
  }

  const capped = buildUpcomingReminderDates(
    makeHabit({ reminderTime: '["08:00","09:30","18:45"]' }),
    [],
    now,
  );
  assert.equal(
    capped.length,
    REMINDER_MAX_PER_HABIT,
    "the per-habit native scheduling cap must remain exact",
  );
  const expectedCappedDates = Array.from({ length: 21 }, (_, dayOffset) =>
    [8, 12, 18].map((hour) => new Date(2026, 7, 29 + dayOffset, hour).getTime()),
  ).flat();
  expectedCappedDates.push(new Date(2026, 8, 19, 8).getTime());
  for (const times of [
    ["08:00", "12:00", "18:00"],
    ["08:00", "18:00", "12:00"],
    ["12:00", "08:00", "18:00"],
    ["12:00", "18:00", "08:00"],
    ["18:00", "08:00", "12:00"],
    ["18:00", "12:00", "08:00"],
  ]) {
    const habit = makeHabit({ reminderTime: JSON.stringify(times) });
    const encodedTimes = habit.reminderTime;
    assert.deepEqual(
      buildUpcomingReminderDates(habit, [], now).map((date) => date.getTime()),
      expectedCappedDates,
      "the native cap must select the nearest dates regardless of editor row order",
    );
    assert.equal(habit.reminderTime, encodedTimes, "planning must preserve encoded editor order");
  }

  const originalTimezone = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    const earlyTimes = Array.from({ length: 61 }, (_, index) => {
      const minute = index + 1;
      return `${Math.floor(minute / 60).toString().padStart(2, "0")}:${(minute % 60).toString().padStart(2, "0")}`;
    });
    const habit = makeHabit({
      startDate: "2026-03-01",
      scheduleHistory: [{ effectiveFrom: "2026-03-01", startDate: "2026-03-01", repeatSchedule: { type: "daily" } }],
      reminderTime: JSON.stringify([...earlyTimes, "02:30", "03:00", "03:30", "04:00", "05:00"]),
    });
    const gapDate = new Date(2026, 2, 8, 2, 30);
    assert.equal(gapDate.getHours(), 3, "the timezone fixture must cross a daylight-saving gap");
    const gapDates = buildUpcomingReminderDates(habit, [], new Date(2026, 2, 8));
    assert.equal(gapDates.length, REMINDER_MAX_PER_HABIT);
    assert.equal(new Set(gapDates.map((date) => date.getTime())).size, REMINDER_MAX_PER_HABIT, "normalized duplicate instants must not consume native capacity twice");
    assert.deepEqual(gapDates.slice(-3).map((date) => [date.getHours(), date.getMinutes()]), [[3, 0], [3, 30], [4, 0]], "actual instants must be ordered before applying the cap across a daylight-saving gap");
  } finally {
    if (originalTimezone == null) delete process.env.TZ;
    else process.env.TZ = originalTimezone;
  }
  assert.deepEqual(
    buildUpcomingReminderDates(
      makeHabit({ isArchived: true, archivedAt: 1 }),
      [],
      now,
    ),
    [],
    "archived habits must never produce reminder dates",
  );
}

function createManualUiScheduler() {
  const scheduled: { cancelled: boolean; task: () => void }[] = [];
  return {
    scheduled,
    schedule(task: () => void): ReminderDeferredWorkHandle {
      const entry = { cancelled: false, task };
      scheduled.push(entry);
      return {
        cancel() {
          entry.cancelled = true;
        },
      };
    },
  };
}

function createReminderServiceHarness(options?: {
  readonly permissionGranted?: boolean;
  readonly existingByHabit?: ReadonlyMap<number, readonly string[]>;
  readonly configureFailures?: number;
  readonly configureResult?: boolean;
  readonly pendingReminderLimit?: number | null;
  readonly preserveScheduledState?: boolean;
  readonly deferPermissionRequest?: boolean;
  readonly permissionRequestFailures?: number;
  readonly readSnapshot?: () => Promise<{
    habits: Habit[];
    notificationsEnabled: boolean;
  }>;
}) {
  const ui = createManualUiScheduler();
  const nativeEvents: string[] = [];
  const cancelled: string[] = [];
  const scheduled: { habitId: number; date: Date }[] = [];
  let nativeInFlight = 0;
  let maxNativeInFlight = 0;
  let yieldCount = 0;
  let recordReadCount = 0;
  let scheduledListReadCount = 0;
  let permissionCount = 0;
  let permissionGranted = options?.permissionGranted ?? true;
  let permissionRequestCount = 0;
  let permissionRequestFailuresRemaining =
    options?.permissionRequestFailures ?? 0;
  let releasePermissionRequest: (() => void) | null = null;
  let markPermissionRequestStarted!: () => void;
  const permissionRequestStarted = new Promise<void>((resolve) => {
    markPermissionRequestStarted = resolve;
  });
  let configureCount = 0;
  let configureFailuresRemaining = options?.configureFailures ?? 0;
  let timezoneSignature = "clock-zone:initial";
  let nextNativeIdentifier = 1;
  let now = new Date(2026, 7, 29, 7, 30, 0, 0);
  let authoritativeHabits: Habit[] = [reminderHabit];
  let authoritativeMaster = true;
  let snapshotReadCount = 0;
  let snapshotReadFailures = 0;
  let cancellationFailures = 0;
  let scheduledListReadFailures = 0;
  let scheduledReadBarrier: { wait: Promise<void>; started(): void } | null = null;
  let recordReadBarrier: { wait: Promise<void>; started(): void } | null = null;
  let schedulingFailures = 0;
  let schedulingFailureAfter: number | null = null;
  let records: { habitId: number; date: string; status: string }[] = [];
  const nativeScheduledByHabit = new Map<number, ScheduledHabitReminder[]>();
  if (options?.preserveScheduledState) {
    for (const [habitId, identifiers] of options.existingByHabit ?? []) {
      nativeScheduledByHabit.set(
        habitId,
        identifiers.map((identifier) => ({
          identifier,
          habitId,
          scheduleKey: null,
        })),
      );
    }
  }

  async function nativeMutation(label: string): Promise<void> {
    nativeInFlight += 1;
    maxNativeInFlight = Math.max(maxNativeInFlight, nativeInFlight);
    nativeEvents.push(`${label}:start`);
    await Promise.resolve();
    nativeEvents.push(`${label}:end`);
    nativeInFlight -= 1;
  }

  const notifications: ReminderNotificationPort = {
    pendingReminderLimit: options?.pendingReminderLimit ?? null,
    getHabitReminderScheduleKey(input) {
      return JSON.stringify([
        2,
        input.habitId,
        input.date.getTime(),
        input.habitName,
        "test-copy",
      ]);
    },
    async configure() {
      configureCount += 1;
      if (configureFailuresRemaining > 0) {
        configureFailuresRemaining -= 1;
        throw new Error("expected native configure failure");
      }
      return options?.configureResult ?? true;
    },
    async hasPermission() {
      permissionCount += 1;
      return permissionGranted;
    },
    async readPermissionStatus() {
      return permissionGranted ? "granted" : "denied";
    },
    async requestPermission() {
      permissionRequestCount += 1;
      markPermissionRequestStarted();
      if (permissionRequestFailuresRemaining > 0) {
        permissionRequestFailuresRemaining -= 1;
        throw new Error("expected native permission request failure");
      }
      if (options?.deferPermissionRequest) {
        await new Promise<void>((resolve) => {
          releasePermissionRequest = resolve;
        });
      }
      return permissionGranted;
    },
    async listScheduledHabitReminders() {
      scheduledListReadCount += 1;
      const barrier = scheduledReadBarrier;
      scheduledReadBarrier = null;
      if (barrier) {
        barrier.started();
        await barrier.wait;
      }
      if (scheduledListReadFailures > 0) {
        scheduledListReadFailures -= 1;
        throw new Error("expected pending-list read failure");
      }
      if (options?.preserveScheduledState) {
        return new Map(
          [...nativeScheduledByHabit.entries()].map(([habitId, reminders]) => [
            habitId,
            reminders.map((reminder) => ({ ...reminder })),
          ]),
        );
      }
      const initialByHabit: ReadonlyMap<number, readonly string[]> =
        options?.existingByHabit ?? new Map<number, readonly string[]>();
      return new Map(
        [...initialByHabit.entries()].map(([habitId, identifiers]) => [
          habitId,
          identifiers.map((identifier) => ({
            identifier,
            habitId,
            scheduleKey: null,
          })),
        ]),
      );
    },
    async cancelScheduledReminder(identifier) {
      if (cancellationFailures > 0) {
        cancellationFailures -= 1;
        throw new Error("expected native cancellation failure");
      }
      await nativeMutation(`cancel:${identifier}`);
      cancelled.push(identifier);
      if (options?.preserveScheduledState) {
        for (const [habitId, reminders] of nativeScheduledByHabit) {
          const next = reminders.filter(
            (reminder) => reminder.identifier !== identifier,
          );
          if (next.length > 0) nativeScheduledByHabit.set(habitId, next);
          else nativeScheduledByHabit.delete(habitId);
        }
      }
    },
    async scheduleHabitReminder(input) {
      if (schedulingFailureAfter != null) {
        if (schedulingFailureAfter === 0) {
          schedulingFailureAfter = null;
          throw new Error("expected partial native scheduling failure");
        }
        schedulingFailureAfter -= 1;
      }
      if (schedulingFailures > 0) {
        schedulingFailures -= 1;
        throw new Error("expected native scheduling failure");
      }
      await nativeMutation(`schedule:${input.habitId}`);
      scheduled.push({ habitId: input.habitId, date: input.date });
      if (options?.preserveScheduledState) {
        const reminder = {
          identifier: `new-${nextNativeIdentifier}`,
          habitId: input.habitId,
          scheduleKey: notifications.getHabitReminderScheduleKey(input),
        };
        nextNativeIdentifier += 1;
        const existing = nativeScheduledByHabit.get(input.habitId);
        if (existing) existing.push(reminder);
        else nativeScheduledByHabit.set(input.habitId, [reminder]);
      }
    },
    subscribeToResponses() {
      return () => {};
    },
  };

  const service = createReminderService({
    snapshot: {
      async readSnapshot() {
        snapshotReadCount += 1;
        if (snapshotReadFailures > 0) {
          snapshotReadFailures -= 1;
          throw new Error("expected snapshot read failure");
        }
        return options?.readSnapshot
          ? options.readSnapshot()
          : { habits: authoritativeHabits, notificationsEnabled: authoritativeMaster };
      },
    },
    dayRecords: {
      async readByHabitIds() {
        recordReadCount += 1;
        const snapshot = [...records];
        const barrier = recordReadBarrier;
        recordReadBarrier = null;
        if (barrier) {
          barrier.started();
          await barrier.wait;
        }
        return snapshot;
      },
    },
    notifications,
    workScheduling: {
      scheduleAfterUiSettles: ui.schedule,
      isAppActive: () => true,
      async yieldToUi() {
        yieldCount += 1;
        await Promise.resolve();
      },
    },
    clock: {
      now: () => now,
      timezoneSignature: () => timezoneSignature,
    },
  });

  return {
    service,
    nativeEvents,
    cancelled,
    scheduled,
    get snapshotReadCount() {
      return snapshotReadCount;
    },
    setSnapshot(habits: Habit[], enabled = true) {
      authoritativeHabits = habits;
      authoritativeMaster = enabled;
    },
    failSnapshotReads(count = 1) {
      snapshotReadFailures = count;
    },
    failCancellations(count = 1) {
      cancellationFailures = count;
    },
    failScheduledListReads(count = 1) {
      scheduledListReadFailures = count;
    },
    holdNextScheduledListRead() {
      let release!: () => void;
      let started!: () => void;
      const wait = new Promise<void>((resolve) => { release = resolve; });
      const observed = new Promise<void>((resolve) => { started = resolve; });
      scheduledReadBarrier = { wait, started };
      return { started: observed, release };
    },
    holdNextRecordRead() {
      let release!: () => void;
      let started!: () => void;
      const wait = new Promise<void>((resolve) => { release = resolve; });
      const observed = new Promise<void>((resolve) => { started = resolve; });
      recordReadBarrier = { wait, started };
      return { started: observed, release };
    },
    deliverReminder(identifier: string) {
      for (const [habitId, reminders] of nativeScheduledByHabit) {
        nativeScheduledByHabit.set(habitId, reminders.filter((reminder) => reminder.identifier !== identifier));
      }
    },
    failScheduling(count = 1) {
      schedulingFailures = count;
    },
    failSchedulingAfter(successCount: number) {
      schedulingFailureAfter = successCount;
    },
    setRecords(next: typeof records) {
      records = next;
    },
    setNow(value: Date) {
      now = value;
    },
    pendingSchedules() {
      return [...nativeScheduledByHabit.values()].flat();
    },
    expireBefore(value: Date) {
      for (const [habitId, reminders] of nativeScheduledByHabit) {
        nativeScheduledByHabit.set(habitId, reminders.filter((reminder) => {
          if (!reminder.scheduleKey) return true;
          return Number((JSON.parse(reminder.scheduleKey) as unknown[])[2]) > value.getTime();
        }));
      }
    },
    get maxNativeInFlight() {
      return maxNativeInFlight;
    },
    get yieldCount() {
      return yieldCount;
    },
    get recordReadCount() {
      return recordReadCount;
    },
    get scheduledListReadCount() {
      return scheduledListReadCount;
    },
    get permissionCount() {
      return permissionCount;
    },
    get permissionRequestCount() {
      return permissionRequestCount;
    },
    setPermissionGranted(granted: boolean) {
      permissionGranted = granted;
    },
    permissionRequestStarted,
    releasePermissionRequest() {
      releasePermissionRequest?.();
      releasePermissionRequest = null;
    },
    get configureCount() {
      return configureCount;
    },
    setTimezoneSignature(value: string) {
      timezoneSignature = value;
    },
  };
}

async function runDeferredReminderServiceWork(
  service: ReminderService,
): Promise<void> {
  const boundary = await service.flushAndFreezePendingReminderWork();
  await boundary.release("import-aborted");
}

async function auditReminderServiceBehavior(): Promise<void> {
  const sequential = createReminderServiceHarness({
    existingByHabit: new Map([
      [1, ["old-1", "old-2"]],
      [99, ["orphan"]],
    ]),
  });
  sequential.service.scheduleHabitRemindersSync([
    makeHabit({ reminderTime: '["08:00","09:30"]' }),
  ]);
  await runDeferredReminderServiceWork(sequential.service);
  assert.equal(
    sequential.maxNativeInFlight,
    1,
    "native cancellation and scheduling must remain strictly sequential",
  );
  assert.deepEqual(
    sequential.cancelled,
    ["orphan", "old-1", "old-2"],
    "inactive and replaced reminder IDs must retain their cancellation order",
  );
  assert.ok(
    sequential.scheduled.length > 0,
    "an accepted full job must be visible to an immediate import flush",
  );
  assert.ok(
    sequential.yieldCount > 0,
    "large native rebuilds must cross bounded cooperative yield points",
  );
  const lastCancelEnd = sequential.nativeEvents.reduce(
    (latest, event, index) =>
      event.startsWith("cancel:") && event.endsWith(":end") ? index : latest,
    -1,
  );
  const firstScheduleStart = sequential.nativeEvents.findIndex((event) =>
    event.startsWith("schedule:"),
  );
  assert.ok(
    firstScheduleStart > lastCancelEnd,
    "replacement must finish cancellation before scheduling new requests",
  );

  const exact = createReminderServiceHarness({
    existingByHabit: new Map([[1, ["legacy-without-key"]]]),
    preserveScheduledState: true,
  });
  exact.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(exact.service);
  assert.deepEqual(
    exact.cancelled,
    ["legacy-without-key"],
    "a pre-key native request must be replaced once",
  );
  const exactCancelledAfterMigration = exact.cancelled.length;
  const exactScheduledAfterMigration = exact.scheduled.length;
  exact.service.scheduleHabitReminderAfterRecordChange(
    [reminderHabit],
    reminderHabit.id,
  );
  await runDeferredReminderServiceWork(exact.service);
  assert.equal(
    exact.cancelled.length,
    exactCancelledAfterMigration,
    "an unchanged record repair must keep matching native requests",
  );
  assert.equal(
    exact.scheduled.length,
    exactScheduledAfterMigration,
    "an unchanged record repair must not rebuild matching native requests",
  );

  const denied = createReminderServiceHarness({
    permissionGranted: false,
    existingByHabit: new Map([[1, ["keep-when-denied"]]]),
  });
  denied.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(denied.service);
  assert.deepEqual(
    denied.cancelled,
    ["keep-when-denied"],
    "permission denial must remove requests outside the exact current plan",
  );
  assert.equal(denied.recordReadCount, 1);
  assert.equal(denied.scheduled.length, 0);
  assert.equal(
    denied.scheduledListReadCount,
    1,
    "denied delivery permission must not block obsolete native request cleanup",
  );
  assert.equal(
    denied.permissionRequestCount,
    0,
    "background reconciliation must never present notification permission UI",
  );
  const deniedPassiveCheckCount = denied.permissionCount;
  denied.service.scheduleHabitRemindersSync([
    reminderHabit,
    makeHabit({
      id: 2,
      reminderEnabled: false,
      reminderTime: null,
    }),
  ]);
  await runDeferredReminderServiceWork(denied.service);
  assert.equal(
    denied.permissionCount,
    deniedPassiveCheckCount,
    "a denied permission state must settle an unchanged reminder signature instead of creating a retry queue",
  );
  assert.equal(denied.permissionRequestCount, 0);

  const explicitDenied = createReminderServiceHarness({
    permissionGranted: false,
  });
  explicitDenied.service.scheduleHabitRemindersSync([reminderHabit], {
    requestPermission: true,
  });
  await runDeferredReminderServiceWork(explicitDenied.service);
  assert.equal(
    explicitDenied.permissionRequestCount,
    1,
    "an explicit reminder-enable intent must own exactly one permission request",
  );
  const explicitDeniedCheckCount = explicitDenied.permissionCount;
  explicitDenied.service.scheduleHabitRemindersSync([
    reminderHabit,
    makeHabit({
      id: 2,
      reminderEnabled: false,
      reminderTime: null,
    }),
  ]);
  await runDeferredReminderServiceWork(explicitDenied.service);
  assert.equal(explicitDenied.permissionRequestCount, 1);
  assert.equal(
    explicitDenied.scheduledListReadCount,
    1,
    "an explicitly denied request must still inspect stale native schedules once",
  );
  assert.equal(
    explicitDenied.permissionCount,
    explicitDeniedCheckCount,
    "creating an unrelated habit after denial must neither prompt nor restart the settled sync",
  );
  explicitDenied.setPermissionGranted(true);
  await explicitDenied.service.refreshReminderNotificationTimezone();
  assert.equal(
    explicitDenied.permissionRequestCount,
    1,
    "returning from system settings must detect an external grant passively",
  );
  assert.ok(
    explicitDenied.scheduled.length > 0,
    "an externally granted permission must reconcile the previously denied reminder",
  );

  const failedExplicitRequest = createReminderServiceHarness({
    permissionGranted: false,
    permissionRequestFailures: 1,
  });
  failedExplicitRequest.service.scheduleHabitRemindersSync([reminderHabit], {
    requestPermission: true,
  });
  await runDeferredReminderServiceWork(failedExplicitRequest.service);
  assert.equal(failedExplicitRequest.permissionRequestCount, 1);
  failedExplicitRequest.service.scheduleHabitRemindersSync([
    reminderHabit,
    makeHabit({ id: 2, name: "Unrelated", reminderEnabled: false }),
  ]);
  await runDeferredReminderServiceWork(failedExplicitRequest.service);
  assert.equal(
    failedExplicitRequest.permissionRequestCount,
    1,
    "a failed native permission request must consume its one-shot user authority instead of replaying from background repair",
  );
  assert.ok(
    failedExplicitRequest.permissionCount > 0,
    "background repair after a failed explicit request must use a passive permission check",
  );

  const explicitRaced = createReminderServiceHarness({
    permissionGranted: false,
    deferPermissionRequest: true,
  });
  explicitRaced.service.scheduleHabitRemindersSync([reminderHabit], {
    requestPermission: true,
  });
  explicitRaced.service.startPendingReminderWorkBeforeBackground();
  await explicitRaced.permissionRequestStarted;
  explicitRaced.service.scheduleHabitRemindersSync([
    reminderHabit,
    makeHabit({ id: 2, name: "Unrelated", reminderEnabled: false }),
  ]);
  explicitRaced.service.startPendingReminderWorkBeforeBackground();
  explicitRaced.releasePermissionRequest();
  await runDeferredReminderServiceWork(explicitRaced.service);
  assert.equal(
    explicitRaced.permissionRequestCount,
    1,
    "a newer background sync racing a system permission sheet must not present the same request again",
  );

  const globallyLimited = createReminderServiceHarness({
    pendingReminderLimit: IOS_PENDING_REMINDER_LIMIT,
    existingByHabit: new Map([
      [1, ["limited-old-1"]],
      [2, ["limited-old-2"]],
    ]),
  });
  globallyLimited.service.scheduleHabitRemindersSync([
    makeHabit({ id: 1, name: "First", reminderTime: '["08:00","09:30"]' }),
    makeHabit({ id: 2, name: "Second", reminderTime: '["08:00","09:30"]' }),
  ]);
  await runDeferredReminderServiceWork(globallyLimited.service);
  assert.equal(
    globallyLimited.scheduled.length,
    IOS_PENDING_REMINDER_LIMIT,
    "an iOS-style global pending limit must cap the complete app plan, not each habit independently",
  );
  assert.deepEqual(
    new Set(globallyLimited.scheduled.map((entry) => entry.habitId)),
    new Set([1, 2]),
    "the global earliest plan must not let the first habit monopolize iOS notification slots",
  );
  assert.ok(
    globallyLimited.scheduled.every(
      (entry, index, plan) =>
        index === 0 ||
        (plan[index - 1]?.date.getTime() ?? 0) <= entry.date.getTime(),
    ),
    "globally limited reminders must be installed in chronological order",
  );
  const globallyLimitedLastCancel = globallyLimited.nativeEvents.reduce(
    (latest, event, index) =>
      event.startsWith("cancel:") && event.endsWith(":end") ? index : latest,
    -1,
  );
  const globallyLimitedFirstSchedule = globallyLimited.nativeEvents.findIndex(
    (event) => event.startsWith("schedule:"),
  );
  assert.ok(
    globallyLimitedFirstSchedule > globallyLimitedLastCancel,
    "the global iOS replacement must cancel every old active request before installing the new 64-slot plan",
  );

  const androidLimited = createReminderServiceHarness({
    pendingReminderLimit: ANDROID_PENDING_REMINDER_LIMIT,
  });
  androidLimited.service.scheduleHabitRemindersSync(
    Array.from({ length: 17 }, (_, index) => makeHabit({ id: index + 1 })),
  );
  await runDeferredReminderServiceWork(androidLimited.service);
  assert.equal(androidLimited.scheduled.length, ANDROID_PENDING_REMINDER_LIMIT);
  assert.equal(new Set(androidLimited.scheduled.map((entry) => entry.habitId)).size, 17);
  assert.ok(androidLimited.scheduled.every((entry, index, plan) =>
    index === 0 || plan[index - 1].date.getTime() <= entry.date.getTime(),
  ));
  assert.equal(androidLimited.permissionRequestCount, 0);

  const scheduledBeforeLimitedRecordChange = globallyLimited.scheduled.length;
  globallyLimited.service.scheduleHabitReminderAfterRecordChange(
    [
      makeHabit({ id: 1, name: "First", reminderTime: '["08:00","09:30"]' }),
      makeHabit({ id: 2, name: "Second", reminderTime: '["08:00","09:30"]' }),
    ],
    1,
  );
  await runDeferredReminderServiceWork(globallyLimited.service);
  assert.deepEqual(
    new Set(
      globallyLimited.scheduled
        .slice(scheduledBeforeLimitedRecordChange)
        .map((entry) => entry.habitId),
    ),
    new Set([1, 2]),
    "a record change under the iOS global cap must refill the complete cross-habit plan",
  );

  const disabled = createReminderServiceHarness({
    existingByHabit: new Map([
      [1, ["disabled-1"]],
      [2, ["disabled-2"]],
    ]),
  });
  await disabled.service.setReminderNotificationsEnabled(false);
  assert.deepEqual(disabled.cancelled, ["disabled-1", "disabled-2"]);
  assert.equal(
    disabled.permissionCount,
    0,
    "master-disable cancellation must not request notification permission",
  );

  const disabledExplicitHabit = createReminderServiceHarness({
    permissionGranted: false,
  });
  await disabledExplicitHabit.service.setReminderNotificationsEnabled(false);
  disabledExplicitHabit.service.scheduleHabitRemindersSync([reminderHabit], {
    requestPermission: true,
  });
  await runDeferredReminderServiceWork(disabledExplicitHabit.service);
  await disabledExplicitHabit.service.setReminderNotificationsEnabled(true);
  assert.equal(
    disabledExplicitHabit.permissionRequestCount,
    0,
    "a reminder enabled while the global master is off must not leak prompt authority into a later passive restore",
  );

  const passiveMasterRestore = createReminderServiceHarness({
    permissionGranted: false,
  });
  passiveMasterRestore.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(passiveMasterRestore.service);
  await passiveMasterRestore.service.setReminderNotificationsEnabled(false);
  await passiveMasterRestore.service.setReminderNotificationsEnabled(true);
  assert.equal(
    passiveMasterRestore.permissionRequestCount,
    0,
    "load, repair and rollback of an enabled master setting must remain passive",
  );

  const latest = createReminderServiceHarness();
  latest.service.scheduleHabitRemindersSync([
    makeHabit({ id: 1, name: "stale" }),
  ]);
  latest.service.startPendingReminderWorkBeforeBackground();
  latest.service.scheduleHabitRemindersSync([
    makeHabit({ id: 2, name: "latest" }),
  ]);
  latest.service.startPendingReminderWorkBeforeBackground();
  await runDeferredReminderServiceWork(latest.service);
  assert.deepEqual(
    new Set(latest.scheduled.map((entry) => entry.habitId)),
    new Set([2]),
    "a newer full-sync revision must be the sole owner of final native state",
  );

  const recordBatch = createReminderServiceHarness();
  const recordBatchHabits = [
    makeHabit({ id: 1, name: "First" }),
    makeHabit({ id: 2, name: "Second" }),
  ];
  recordBatch.service.scheduleHabitReminderAfterRecordChange(
    recordBatchHabits,
    1,
  );
  recordBatch.service.scheduleHabitReminderAfterRecordChange(
    recordBatchHabits,
    2,
  );
  await runDeferredReminderServiceWork(recordBatch.service);
  assert.equal(
    recordBatch.scheduledListReadCount,
    1,
    "one admitted record batch must read the native schedule only once",
  );
  assert.equal(
    recordBatch.permissionCount,
    1,
    "one admitted record batch must check notification permission only once",
  );
  assert.equal(
    recordBatch.recordReadCount,
    1,
    "one admitted record batch must read all affected habit records together",
  );
  assert.deepEqual(
    new Set(recordBatch.scheduled.map((entry) => entry.habitId)),
    new Set([1, 2]),
    "batching must preserve reminder replacement for every affected habit",
  );
  const deniedRecordBatch = createReminderServiceHarness({
    permissionGranted: false,
    existingByHabit: new Map([[1, ["keep-after-denied-record-change"]]]),
  });
  deniedRecordBatch.service.scheduleHabitReminderAfterRecordChange(
    [reminderHabit],
    reminderHabit.id,
  );
  await runDeferredReminderServiceWork(deniedRecordBatch.service);
  assert.equal(deniedRecordBatch.permissionCount, 1);
  assert.equal(
    deniedRecordBatch.scheduledListReadCount,
    1,
    "a denied record repair must inspect stale native schedules",
  );
  assert.equal(deniedRecordBatch.recordReadCount, 1);
  assert.deepEqual(deniedRecordBatch.cancelled, ["keep-after-denied-record-change"]);
  assert.deepEqual(deniedRecordBatch.scheduled, []);

  const imported = createReminderServiceHarness();
  const importBoundary =
    await imported.service.flushAndFreezePendingReminderWork();
  imported.service.scheduleHabitRemindersSync([
    makeHabit({ id: 3, name: "pre-import" }),
  ]);
  await importBoundary.release("import-committed");
  imported.setSnapshot([makeHabit({ id: 4, name: "imported" })]);
  await imported.service.reconcileReminderNotificationsAfterImport();
  assert.deepEqual(
    new Set(imported.scheduled.map((entry) => entry.habitId)),
    new Set([4]),
    "committed import must discard buffered old work and rebuild exact published state",
  );

  const timezone = createReminderServiceHarness();
  timezone.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(timezone.service);
  const configureCountBeforeRefresh = timezone.configureCount;
  timezone.setTimezoneSignature("clock-zone:changed");
  await timezone.service.refreshReminderNotificationTimezone();
  assert.ok(
    timezone.configureCount > configureCountBeforeRefresh,
    "a changed clock-port timezone signature must force a fresh rebuild",
  );

  const failedToggle = createReminderServiceHarness({
    configureFailures: 1,
    existingByHabit: new Map([[1, ["retry-disabled"]]]),
  });
  await assert.rejects(
    failedToggle.service.setReminderNotificationsEnabled(false),
    /reconciliation failed/,
  );
  assert.equal(failedToggle.cancelled.length, 0);
  await failedToggle.service.setReminderNotificationsEnabled(false);
  assert.deepEqual(
    failedToggle.cancelled,
    ["retry-disabled"],
    "the same reminder setting must retry after an actual native failure",
  );

  const foregroundRepair = createReminderServiceHarness({
    configureFailures: 1,
    existingByHabit: new Map([[1, ["retry-on-foreground"]]]),
  });
  await assert.rejects(
    foregroundRepair.service.setReminderNotificationsEnabled(false),
  );
  await foregroundRepair.service.refreshReminderNotificationTimezone();
  assert.deepEqual(
    foregroundRepair.cancelled,
    ["retry-on-foreground"],
    "an unchanged timezone foreground pass must repair uncertain native state",
  );

  const deferredFullRepair = createReminderServiceHarness({
    configureFailures: 1,
  });
  deferredFullRepair.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(deferredFullRepair.service);
  assert.equal(
    deferredFullRepair.scheduled.length,
    0,
    "a transient deferred full-sync failure must not publish a partial schedule",
  );
  await deferredFullRepair.service.refreshReminderNotificationTimezone();
  assert.ok(
    deferredFullRepair.scheduled.length > 0,
    "a transient deferred full-sync failure must remain dirty for the next explicit foreground repair",
  );

  const failedImport = createReminderServiceHarness({ configureFailures: 1 });
  await (await failedImport.service.flushAndFreezePendingReminderWork()).release("import-committed");
  await assert.rejects(
    failedImport.service.reconcileReminderNotificationsAfterImport(),
    /import reconciliation failed/,
  );
  await failedImport.service.refreshReminderNotificationTimezone();
  assert.ok(
    failedImport.scheduled.length > 0,
    "foreground reconciliation must repair a failed committed-import effect",
  );
  const configureCountAfterRepair = failedImport.configureCount;
  await failedImport.service.refreshReminderNotificationTimezone();
  assert.equal(
    failedImport.configureCount,
    configureCountAfterRepair,
    "a repaired native state must not enter a foreground retry loop",
  );

  const failedChannelRefresh = createReminderServiceHarness({
    configureFailures: 1,
    existingByHabit: new Map([[1, ["must-not-cancel-before-load"]]]),
  });
  failedChannelRefresh.service.scheduleReminderNotificationLocalizationRefresh();
  await runDeferredReminderServiceWork(failedChannelRefresh.service);
  await failedChannelRefresh.service.refreshReminderNotificationTimezone();
  assert.deepEqual(
    failedChannelRefresh.cancelled,
    [],
    "a channel-only retry before habits load must not infer an empty authoritative habit set",
  );

  const supersededFailure = createReminderServiceHarness({
    configureFailures: 1,
  });
  await assert.rejects(
    supersededFailure.service.setReminderNotificationsEnabled(false),
  );
  await supersededFailure.service.setReminderNotificationsEnabled(true);
  const configureCountAfterNewIntent = supersededFailure.configureCount;
  await supersededFailure.service.refreshReminderNotificationTimezone();
  assert.equal(
    supersededFailure.configureCount,
    configureCountAfterNewIntent,
    "a newer successful setting intent must retire the older failed state",
  );

  const deniedImport = createReminderServiceHarness({
    permissionGranted: false,
  });
  await (await deniedImport.service.flushAndFreezePendingReminderWork()).release("import-committed");
  await assert.doesNotReject(() =>
    deniedImport.service.reconcileReminderNotificationsAfterImport(),
  );
  const deniedPermissionCount = deniedImport.permissionCount;
  const deniedConfigureCount = deniedImport.configureCount;
  await deniedImport.service.refreshReminderNotificationTimezone();
  assert.equal(
    deniedImport.permissionCount,
    deniedPermissionCount + 1,
    "foreground repair may passively detect a permission changed in system settings",
  );
  assert.equal(
    deniedImport.configureCount,
    deniedConfigureCount,
    "permission denial is a completed attempt, not a foreground retry loop",
  );

  const unsupported = createReminderServiceHarness({
    configureResult: false,
  });
  await (await unsupported.service.flushAndFreezePendingReminderWork()).release("import-committed");
  await assert.doesNotReject(() =>
    unsupported.service.reconcileReminderNotificationsAfterImport(),
  );
  const unsupportedConfigureCount = unsupported.configureCount;
  await unsupported.service.refreshReminderNotificationTimezone();
  assert.equal(
    unsupported.configureCount,
    unsupportedConfigureCount,
    "an unsupported notification runtime must not retry on every foreground",
  );
}

async function auditReminderSnapshotRecovery(): Promise<void> {
  const source = createReminderSnapshotReader({
    readHabits: async () => [reminderHabit],
    readSettings: async () => [{ key: SETTINGS_KEYS.REMINDER_NOTIFICATIONS_ENABLED, value: "false" }],
  });
  assert.equal((await source.readSnapshot()).notificationsEnabled, false);
  for (const value of ["true", "null", "invalid-json"]) {
    const reader = createReminderSnapshotReader({
      readHabits: async () => [reminderHabit],
      readSettings: async () => [{ key: SETTINGS_KEYS.REMINDER_NOTIFICATIONS_ENABLED, value }],
    });
    assert.equal((await reader.readSnapshot()).notificationsEnabled, true);
  }
  for (const failingOwner of ["habits", "settings"]) {
    const reader = createReminderSnapshotReader({
      readHabits: async () => {
        if (failingOwner === "habits") throw new Error("expected habits read failure");
        return [reminderHabit];
      },
      readSettings: async () => {
        if (failingOwner === "settings") throw new Error("expected settings read failure");
        return [];
      },
    });
    await assert.rejects(reader.readSnapshot(), /expected .* read failure/);
  }

  const imported = makeHabit({ id: 4, name: "Imported" });
  const repair = createReminderServiceHarness({ preserveScheduledState: true });
  repair.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(repair.service);
  const boundary = await repair.service.flushAndFreezePendingReminderWork();
  repair.service.scheduleHabitRemindersSync([makeHabit({ id: 3, name: "Buffered" })], { requestPermission: true });
  repair.setSnapshot([imported]);
  await boundary.release("import-committed");
  repair.failSnapshotReads();
  const reconcile = loadSourceCallableForAudit<() => Promise<void>>(
    readProjectFile("src/composition/data-transfer.ts"),
    "reconcileCommittedDataTransferPlatformState",
    { reconcileReminderNotificationsAfterImport: () => repair.service.reconcileReminderNotificationsAfterImport() },
  );
  const scheduledBeforeImport = repair.scheduled.length;
  await reconcile();
  assert.equal(repair.snapshotReadCount, 1, "the actual import composition callback must attempt the authoritative read");
  assert.equal(repair.scheduled.length, scheduledBeforeImport, "a failed authoritative read must not schedule captured pre-import habits");
  const firstForeground = repair.service.refreshReminderNotificationTimezone();
  const duplicateForeground = repair.service.refreshReminderNotificationTimezone();
  assert.strictEqual(duplicateForeground, firstForeground, "duplicate foreground callbacks must share one repair");
  await firstForeground;
  assert.equal(repair.snapshotReadCount, 2, "foreground must reread the imported database after a failed first read");
  assert.deepEqual(new Set(repair.pendingSchedules().map((request) => request.habitId)), new Set([4]));
  assert.equal(repair.permissionRequestCount, 0, "discarded pre-import prompt intent must not survive into recovery");
  const configureAfterRepair = repair.configureCount;
  await repair.service.refreshReminderNotificationTimezone();
  assert.equal(repair.snapshotReadCount, 2);
  assert.equal(repair.configureCount, configureAfterRepair, "a successful recovery must settle instead of retrying on each foreground");

  let completeRead!: (snapshot: { habits: Habit[]; notificationsEnabled: boolean }) => void;
  let markReadStarted!: () => void;
  const readStarted = new Promise<void>((resolve) => { markReadStarted = resolve; });
  let readCount = 0;
  const newest = makeHabit({ id: 8, name: "Newest" });
  const raced = createReminderServiceHarness({
    preserveScheduledState: true,
    async readSnapshot() {
      readCount += 1;
      if (readCount > 1) return { habits: [newest], notificationsEnabled: false };
      markReadStarted();
      return new Promise((resolve) => { completeRead = resolve; });
    },
  });
  raced.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(raced.service);
  await (await raced.service.flushAndFreezePendingReminderWork()).release("import-committed");
  const recovery = raced.service.refreshReminderNotificationTimezone();
  await readStarted;
  raced.service.scheduleHabitRemindersSync([newest]);
  const disable = raced.service.setReminderNotificationsEnabled(false);
  completeRead({ habits: [imported], notificationsEnabled: true });
  await Promise.all([recovery, disable]);
  await runDeferredReminderServiceWork(raced.service);
  assert.equal(readCount, 2, "a durable intent accepted during a snapshot read must invalidate and reread both snapshot halves");
  assert.deepEqual(raced.pendingSchedules(), [], "a stale imported master must not overwrite the newer disabled master");
  assert.ok(raced.scheduled.every((entry) => entry.habitId === 1), "a superseded snapshot read must never reach native scheduling");

  let rejectStaleRead!: (error: Error) => void;
  let markStaleReadStarted!: () => void;
  const staleReadStarted = new Promise<void>((resolve) => { markStaleReadStarted = resolve; });
  let failingReadCount = 0;
  const staleFailure = createReminderServiceHarness({
    async readSnapshot() {
      failingReadCount += 1;
      if (failingReadCount > 1) return { habits: [newest], notificationsEnabled: false };
      markStaleReadStarted();
      return new Promise((_, reject) => { rejectStaleRead = reject; });
    },
  });
  await (await staleFailure.service.flushAndFreezePendingReminderWork()).release("import-committed");
  const pendingForeground = staleFailure.service.refreshReminderNotificationTimezone();
  await staleReadStarted;
  const newerMaster = staleFailure.service.setReminderNotificationsEnabled(false);
  rejectStaleRead(new Error("expected superseded read failure"));
  await Promise.all([pendingForeground, newerMaster]);
  assert.equal(failingReadCount, 2, "a superseded read error must retry the current generation rather than fail a newer master command");
  assert.deepEqual(staleFailure.scheduled, []);

  for (let turns = 0; turns < 9; turns += 1) {
    let resolveSnapshot!: (snapshot: { habits: Habit[]; notificationsEnabled: boolean }) => void;
    const snapshotGate = new Promise<{ habits: Habit[]; notificationsEnabled: boolean }>((resolve) => { resolveSnapshot = resolve; });
    const masterRace = createReminderServiceHarness({
      preserveScheduledState: true,
      readSnapshot: () => snapshotGate,
    });
    await (await masterRace.service.flushAndFreezePendingReminderWork()).release("import-committed");
    const olderDisable = masterRace.service.setReminderNotificationsEnabled(false);
    let newerEnable!: Promise<void>;
    const admission = snapshotGate.then(async () => {
      for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
      newerEnable = masterRace.service.setReminderNotificationsEnabled(true);
    });
    resolveSnapshot({ habits: [imported], notificationsEnabled: true });
    await Promise.all([olderDisable, admission]);
    assert.ok(newerEnable, "the newer master command must actually be delivered");
    await newerEnable;
    assert.equal(masterRace.pendingSchedules().length, 31, `a newer enabled master must survive an older recovery continuation at microtask offset ${turns}`);
  }

  const passiveRetry = createReminderServiceHarness({ preserveScheduledState: true });
  passiveRetry.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(passiveRetry.service);
  await (await passiveRetry.service.flushAndFreezePendingReminderWork()).release("import-committed");
  passiveRetry.setSnapshot([imported]);
  passiveRetry.failSnapshotReads(2);
  await assert.rejects(passiveRetry.service.reconcileReminderNotificationsAfterImport(), /snapshot read failure/);
  passiveRetry.service.scheduleReminderNotificationLocalizationRefresh();
  await runDeferredReminderServiceWork(passiveRetry.service);
  assert.equal(passiveRetry.snapshotReadCount, 2);
  passiveRetry.service.scheduleHabitReminderAfterRecordChange([imported], imported.id);
  await runDeferredReminderServiceWork(passiveRetry.service);
  assert.deepEqual(new Set(passiveRetry.pendingSchedules().map((request) => request.habitId)), new Set([4]), "record retry must recover the full authoritative generation after repeated read failures");
}

async function auditDeniedReminderCleanup(): Promise<void> {
  for (const replacement of [
    makeHabit({ isArchived: true }),
    makeHabit({ reminderEnabled: false }),
    makeHabit({ name: "Renamed" }),
    makeHabit({ reminderTime: "09:30" }),
    null,
  ]) {
    const harness = createReminderServiceHarness({ preserveScheduledState: true });
    const other = makeHabit({ id: 2, name: "Other" });
    harness.service.scheduleHabitRemindersSync([reminderHabit, other]);
    await runDeferredReminderServiceWork(harness.service);
    const retainedIds = harness.pendingSchedules().filter((request) => request.habitId === 2).map((request) => request.identifier);
    const schedulesBeforeDenial = harness.scheduled.length;
    harness.setPermissionGranted(false);
    harness.service.scheduleHabitRemindersSync(replacement ? [replacement, other] : [other]);
    await runDeferredReminderServiceWork(harness.service);
    assert.deepEqual(harness.pendingSchedules().map((request) => request.identifier), retainedIds, "denied mixed plans must remove only requests no longer matching the desired plan");
    assert.equal(harness.scheduled.length, schedulesBeforeDenial, "cleanup under denied delivery permission must not create missing requests");
    assert.equal(harness.permissionRequestCount, 0);
  }

  const recorded = createReminderServiceHarness({ preserveScheduledState: true });
  recorded.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(recorded.service);
  const original = recorded.pendingSchedules();
  recorded.setPermissionGranted(false);
  recorded.setRecords([{ habitId: 1, date: "2026-08-29", status: "done" }]);
  recorded.service.scheduleHabitReminderAfterRecordChange([reminderHabit], 1);
  await runDeferredReminderServiceWork(recorded.service);
  assert.equal(recorded.pendingSchedules().length, original.length - 1, "a handled day must lose its pending request even while permission is denied");

  const failedCleanup = createReminderServiceHarness({ preserveScheduledState: true });
  failedCleanup.service.scheduleHabitRemindersSync([reminderHabit, makeHabit({ id: 2 })]);
  await runDeferredReminderServiceWork(failedCleanup.service);
  failedCleanup.setPermissionGranted(false);
  failedCleanup.failCancellations();
  failedCleanup.service.scheduleHabitRemindersSync([makeHabit({ id: 2 })]);
  await runDeferredReminderServiceWork(failedCleanup.service);
  await failedCleanup.service.refreshReminderNotificationTimezone();
  assert.deepEqual(new Set(failedCleanup.pendingSchedules().map((request) => request.habitId)), new Set([2]), "a denied cleanup error must remain dirty for foreground retry");

  const partial = createReminderServiceHarness({ preserveScheduledState: true });
  partial.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(partial.service);
  partial.failScheduling();
  partial.service.scheduleHabitRemindersSync([makeHabit({ reminderTime: "09:30" })]);
  await runDeferredReminderServiceWork(partial.service);
  assert.deepEqual(partial.pendingSchedules(), []);
  await partial.service.refreshReminderNotificationTimezone();
  assert.equal(partial.pendingSchedules().length, 31, "failed replacement after cancellation must be rebuilt on passive foreground retry");
  assert.equal(new Set(partial.pendingSchedules().map((request) => request.scheduleKey)).size, 31);

  const partialCreation = createReminderServiceHarness({ preserveScheduledState: true });
  partialCreation.failSchedulingAfter(2);
  partialCreation.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(partialCreation.service);
  assert.equal(partialCreation.pendingSchedules().length, 2, "a native failure may leave an installed prefix of the plan");
  const installedPrefix = partialCreation.pendingSchedules().map((request) => request.identifier);
  await partialCreation.service.refreshReminderNotificationTimezone();
  assert.equal(partialCreation.pendingSchedules().length, 31);
  assert.ok(installedPrefix.every((identifier) => partialCreation.pendingSchedules().some((request) => request.identifier === identifier)), "repair must retain an exact installed prefix instead of recreating it");
}

async function auditReminderCivilDateRefill(): Promise<void> {
  const ordinary = createReminderServiceHarness({ preserveScheduledState: true });
  ordinary.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(ordinary.service);
  const nextDate = new Date(2026, 7, 30, 7, 30);
  ordinary.setNow(nextDate);
  ordinary.expireBefore(nextDate);
  ordinary.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(ordinary.service);
  assert.equal(ordinary.pendingSchedules().length, 31, "an unchanged habit signature on a new civil date must not skip planning");

  const rapid = createReminderServiceHarness({ preserveScheduledState: true });
  rapid.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(rapid.service);
  rapid.service.scheduleHabitRemindersSync([makeHabit({ id: 2 })]);
  rapid.service.startPendingReminderWorkBeforeBackground();
  rapid.service.scheduleHabitRemindersSync([reminderHabit]);
  rapid.service.startPendingReminderWorkBeforeBackground();
  await runDeferredReminderServiceWork(rapid.service);
  assert.equal(rapid.pendingSchedules().length, 31);
  assert.deepEqual(new Set(rapid.pendingSchedules().map((request) => request.habitId)), new Set([1]), "rapid A-to-B-to-A must settle only the latest desired plan");

  for (const limit of [null, IOS_PENDING_REMINDER_LIMIT]) {
    const harness = createReminderServiceHarness({ preserveScheduledState: true, pendingReminderLimit: limit });
    const habits = limit == null ? [reminderHabit] : [
      makeHabit({ reminderTime: '["08:00","09:30"]' }),
      makeHabit({ id: 2, reminderTime: '["08:00","09:30"]' }),
      makeHabit({ id: 3, reminderTime: '["08:00","09:30"]' }),
    ];
    harness.service.scheduleHabitRemindersSync(habits);
    await runDeferredReminderServiceWork(harness.service);
    const initialCount = harness.pendingSchedules().length;
    assert.equal(initialCount, limit ?? 31);
    const nextDay = new Date(2026, 7, 30, 7, 30);
    harness.setNow(nextDay);
    harness.expireBefore(nextDay);
    const readsBefore = harness.scheduledListReadCount;
    const refresh = harness.service.refreshReminderNotificationTimezone();
    assert.strictEqual(harness.service.refreshReminderNotificationTimezone(), refresh);
    await refresh;
    assert.equal(harness.scheduledListReadCount, readsBefore + 1, "one new civil date must coalesce into one complete native plan read");
    assert.equal(harness.pendingSchedules().length, initialCount, "the new civil date must refill expired one-shot slots without extending limits");
    if (limit == null) {
      const latest = Math.max(...harness.pendingSchedules().map((request) => Number((JSON.parse(request.scheduleKey!) as unknown[])[2])));
      assert.equal(latest, new Date(2026, 8, 29, 8).getTime(), "the horizon must include exactly the new now+30 civil day");
    }
    const schedulesAfterRefill = harness.scheduled.length;
    const readsAfterRefill = harness.scheduledListReadCount;
    await harness.service.refreshReminderNotificationTimezone();
    assert.equal(harness.scheduledListReadCount, readsAfterRefill);
    assert.equal(harness.scheduled.length, schedulesAfterRefill);
    assert.equal(harness.permissionRequestCount, 0, "civil-date maintenance must never reuse explicit prompt authority");
    const later = new Date(2026, 11, 1, 7, 30);
    harness.setNow(later);
    harness.expireBefore(later);
    await harness.service.refreshReminderNotificationTimezone();
    assert.equal(harness.pendingSchedules().length, initialCount, "a long background interval must refill an exhausted plan");
  }
}

async function auditReminderSameDayCapacity(): Promise<void> {
  const date = (hour: number, minute = 0) => new Date(2026, 7, 29, hour, minute);
  const epoch = (request: ScheduledHabitReminder) => Number((JSON.parse(request.scheduleKey!) as unknown[])[2]);
  const habits = Array.from({ length: 33 }, (_, index) => makeHabit({
    id: index + 1,
    reminderTime: '["08:00","18:00"]',
  }));
  const ios = createReminderServiceHarness({ preserveScheduledState: true, pendingReminderLimit: IOS_PENDING_REMINDER_LIMIT });
  ios.service.scheduleHabitRemindersSync(habits);
  await runDeferredReminderServiceWork(ios.service);
  assert.equal(ios.pendingSchedules().length, 64);
  const readsBeforeEdge = ios.scheduledListReadCount;
  await ios.service.refreshReminderNotificationTimezone();
  assert.equal(ios.scheduledListReadCount, readsBeforeEdge, "foreground before an admitted trigger must not read or rebuild the native plan");
  ios.setNow(date(9));
  ios.expireBefore(date(9));
  const refresh = ios.service.refreshReminderNotificationTimezone();
  assert.strictEqual(ios.service.refreshReminderNotificationTimezone(), refresh);
  await refresh;
  assert.equal(ios.scheduledListReadCount, readsBeforeEdge + 1);
  assert.equal(ios.pendingSchedules().length, 64);
  assert.equal(ios.pendingSchedules().filter((request) => epoch(request) === date(18).getTime()).length, 33, "all same-day evening requests must fill capacity freed by morning delivery");
  const settledReads = ios.scheduledListReadCount;
  await ios.service.refreshReminderNotificationTimezone();
  assert.equal(ios.scheduledListReadCount, settledReads, "a refilled plan must stay idle until its next trigger");
  assert.equal(ios.permissionRequestCount, 0);

  const dense = createReminderServiceHarness({
    preserveScheduledState: true,
    pendingReminderLimit: ANDROID_PENDING_REMINDER_LIMIT,
  });
  dense.service.scheduleHabitRemindersSync([makeHabit({
    reminderTime: JSON.stringify(Array.from({ length: 10 }, (_, index) => `${index + 10}:00`)),
  })]);
  await runDeferredReminderServiceWork(dense.service);
  assert.equal(dense.pendingSchedules().length, 310, "a single Android habit may use the remaining global capacity across the horizon");
  assert.equal(Math.max(...dense.pendingSchedules().map(epoch)), new Date(2026, 8, 28, 19).getTime());

  const times = Array.from({ length: 65 }, (_, index) => `${String(8 + Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}`);
  const android = createReminderServiceHarness({ preserveScheduledState: true });
  android.service.scheduleHabitRemindersSync([makeHabit({ reminderTime: JSON.stringify(times) })]);
  await runDeferredReminderServiceWork(android.service);
  android.setNow(date(8, 1));
  android.expireBefore(date(8, 1));
  await android.service.refreshReminderNotificationTimezone();
  assert.equal(android.pendingSchedules().length, 64);
  assert.ok(android.pendingSchedules().some((request) => epoch(request) === date(9, 4).getTime()), "the next per-habit request must fill a freed same-day slot");

  const partial = createReminderServiceHarness({ preserveScheduledState: true, pendingReminderLimit: IOS_PENDING_REMINDER_LIMIT });
  partial.service.scheduleHabitRemindersSync(habits);
  await runDeferredReminderServiceWork(partial.service);
  partial.setNow(date(9));
  const morning = partial.pendingSchedules().filter((request) => epoch(request) === date(8).getTime());
  partial.deliverReminder(morning[0]!.identifier);
  const lateIdentifiers = morning.slice(1).map((request) => request.identifier);
  await partial.service.refreshReminderNotificationTimezone();
  assert.equal(partial.pendingSchedules().length, 64, "one delivered request frees exactly one native slot");
  assert.deepEqual(partial.cancelled, [], "overdue inexact requests still pending must not be cancelled as if already delivered");
  for (const identifier of lateIdentifiers) assert.ok(partial.pendingSchedules().some((request) => request.identifier === identifier));
  const recordReads = partial.recordReadCount;
  const scheduled = partial.scheduled.length;
  await partial.service.refreshReminderNotificationTimezone();
  assert.equal(partial.recordReadCount, recordReads, "an unchanged overdue native queue must not rebuild candidates on every resume");
  assert.equal(partial.scheduled.length, scheduled);
  for (const identifier of lateIdentifiers) partial.deliverReminder(identifier);
  await partial.service.refreshReminderNotificationTimezone();
  assert.equal(partial.pendingSchedules().filter((request) => epoch(request) === date(18).getTime()).length, 33);
  assert.equal(partial.pendingSchedules().length, 64);

  const regular = createReminderServiceHarness({ preserveScheduledState: true, pendingReminderLimit: ANDROID_PENDING_REMINDER_LIMIT });
  regular.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(regular.service);
  const late = regular.pendingSchedules().find((reminder) => epoch(reminder) === date(8).getTime())!;
  regular.setNow(date(9));
  regular.service.scheduleHabitRemindersSync([reminderHabit, makeHabit({ id: 2 })]);
  await runDeferredReminderServiceWork(regular.service);
  assert.ok(regular.pendingSchedules().some((reminder) => reminder.identifier === late.identifier), "unrelated plan changes must preserve an inexact alarm still pending today");
  regular.setNow(new Date(2026, 7, 30, 9));
  await regular.service.refreshReminderNotificationTimezone();
  assert.ok(!regular.pendingSchedules().some((reminder) => reminder.identifier === late.identifier), "the next day's plan must not keep a stale previous-day alarm");

  const failed = createReminderServiceHarness({ preserveScheduledState: true, pendingReminderLimit: IOS_PENDING_REMINDER_LIMIT });
  failed.service.scheduleHabitRemindersSync(habits);
  await runDeferredReminderServiceWork(failed.service);
  failed.setNow(date(9));
  const firstMorning = failed.pendingSchedules().find((request) => epoch(request) === date(8).getTime())!;
  failed.deliverReminder(firstMorning.identifier);
  failed.failScheduledListReads();
  await assert.rejects(failed.service.refreshReminderNotificationTimezone(), /foreground reconciliation failed/);
  await failed.service.refreshReminderNotificationTimezone();
  assert.equal(failed.pendingSchedules().length, 64);
  assert.deepEqual(failed.cancelled, [], "a capacity-probe retry must retain unconsumed overdue requests");
  assert.equal(failed.permissionRequestCount, 0);

  const partialFailure = createReminderServiceHarness({ preserveScheduledState: true, pendingReminderLimit: IOS_PENDING_REMINDER_LIMIT });
  partialFailure.service.scheduleHabitRemindersSync(habits);
  await runDeferredReminderServiceWork(partialFailure.service);
  partialFailure.setNow(date(9));
  partialFailure.deliverReminder(partialFailure.pendingSchedules().find((request) => epoch(request) === date(8).getTime())!.identifier);
  partialFailure.failScheduling();
  await assert.rejects(partialFailure.service.refreshReminderNotificationTimezone(), /foreground reconciliation failed/);
  await partialFailure.service.refreshReminderNotificationTimezone();
  assert.equal(partialFailure.pendingSchedules().length, 64);
  assert.deepEqual(partialFailure.cancelled, [], "a failed native creation must retry without cancelling retained overdue requests");

  const interrupted = createReminderServiceHarness({ preserveScheduledState: true, pendingReminderLimit: IOS_PENDING_REMINDER_LIMIT });
  interrupted.service.scheduleHabitRemindersSync(habits);
  await runDeferredReminderServiceWork(interrupted.service);
  interrupted.setNow(date(9));
  interrupted.expireBefore(date(9));
  interrupted.failSchedulingAfter(1);
  await assert.rejects(interrupted.service.refreshReminderNotificationTimezone(), /foreground reconciliation failed/);
  const acceptedBeforeFailure = interrupted.pendingSchedules().map((request) => request.identifier);
  interrupted.setNow(date(19));
  await interrupted.service.refreshReminderNotificationTimezone();
  assert.deepEqual(interrupted.cancelled, [], "an accepted native request must retain overdue ownership if a later creation fails");
  for (const identifier of acceptedBeforeFailure) assert.ok(interrupted.pendingSchedules().some((request) => request.identifier === identifier));
  assert.equal(interrupted.pendingSchedules().length, 64);

  const superseded = createReminderServiceHarness({ preserveScheduledState: true });
  superseded.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(superseded.service);
  superseded.setNow(date(9));
  superseded.expireBefore(date(9));
  const heldRead = superseded.holdNextScheduledListRead();
  const oldRefresh = superseded.service.refreshReminderNotificationTimezone();
  await heldRead.started;
  superseded.service.scheduleHabitRemindersSync([makeHabit({ reminderTime: '["19:00"]' })]);
  superseded.service.startPendingReminderWorkBeforeBackground();
  heldRead.release();
  await oldRefresh;
  await runDeferredReminderServiceWork(superseded.service);
  assert.ok(superseded.pendingSchedules().every((request) => new Date(epoch(request)).getHours() === 19), "a newer full revision must supersede an in-flight capacity refill");

  const replaced = createReminderServiceHarness({ preserveScheduledState: true });
  replaced.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(replaced.service);
  replaced.setNow(date(9));
  replaced.expireBefore(date(9));
  const replacement = await replaced.service.flushAndFreezePendingReminderWork();
  const bufferedRefresh = replaced.service.refreshReminderNotificationTimezone();
  replaced.setSnapshot([makeHabit({ id: 2, reminderTime: '["20:00"]' })]);
  await replacement.release("import-committed");
  await bufferedRefresh;
  await replaced.service.reconcileReminderNotificationsAfterImport();
  assert.ok(replaced.pendingSchedules().every((request) => request.habitId === 2 && new Date(epoch(request)).getHours() === 20), "replacement must discard buffered refill ownership and rebuild from the imported snapshot");
  const importedReads = replaced.scheduledListReadCount;
  await replaced.service.refreshReminderNotificationTimezone();
  assert.equal(replaced.scheduledListReadCount, importedReads);

  const denied = createReminderServiceHarness({ preserveScheduledState: true });
  denied.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(denied.service);
  denied.setNow(date(9));
  denied.expireBefore(date(9));
  denied.setPermissionGranted(false);
  await denied.service.refreshReminderNotificationTimezone();
  assert.equal(denied.permissionRequestCount, 0, "capacity maintenance must not acquire permission-prompt authority after revocation");
  await denied.service.setReminderNotificationsEnabled(false);
  assert.equal(denied.pendingSchedules().length, 0);
  const disabledReads = denied.scheduledListReadCount;
  await denied.service.refreshReminderNotificationTimezone();
  assert.equal(denied.scheduledListReadCount, disabledReads, "disabled reminders must discard their admitted trigger hints");

  const changed = createReminderServiceHarness({ preserveScheduledState: true });
  changed.service.scheduleHabitRemindersSync([reminderHabit]);
  await runDeferredReminderServiceWork(changed.service);
  changed.setNow(date(9));
  changed.setRecords([{ habitId: reminderHabit.id, date: "2026-08-29", status: "done" }]);
  changed.service.scheduleHabitReminderAfterRecordChange([reminderHabit], reminderHabit.id);
  await runDeferredReminderServiceWork(changed.service);
  assert.ok(changed.pendingSchedules().every((request) => epoch(request) > date(9).getTime()), "authoritative record reconciliation must remove handled overdue requests");
  const readsAfterRecord = changed.scheduledListReadCount;
  await changed.service.refreshReminderNotificationTimezone();
  assert.equal(changed.scheduledListReadCount, readsAfterRecord, "record reconciliation must replace the capacity hint for its scope");
  changed.service.scheduleHabitRemindersSync([makeHabit({ reminderTime: '["19:00"]' })]);
  await runDeferredReminderServiceWork(changed.service);
  assert.ok(changed.pendingSchedules().every((request) => new Date(epoch(request)).getHours() === 19));
  changed.setNow(date(7));
  const readsBeforeRollback = changed.scheduledListReadCount;
  await changed.service.refreshReminderNotificationTimezone();
  assert.equal(changed.scheduledListReadCount, readsBeforeRollback, "clock rollback must not resurrect replaced schedules");
}

type NativeNotificationResponseListener = Parameters<
  ReminderNotificationsNativeModule["addNotificationResponseReceivedListener"]
>[0];
type NativeNotificationResponseFixture =
  Parameters<NativeNotificationResponseListener>[0];

async function auditReminderAdmissionOwnership(): Promise<void> {
  for (const pendingReminderLimit of [null, IOS_PENDING_REMINDER_LIMIT]) {
    const makeHarness = () => createReminderServiceHarness({
      preserveScheduledState: true,
      pendingReminderLimit,
    });
    const pendingHabitIds = (harness: ReturnType<typeof makeHarness>) =>
      new Set(harness.pendingSchedules().map((request) => request.habitId));
    const pendingEpochs = (harness: ReturnType<typeof makeHarness>) =>
      harness.pendingSchedules()
        .map((request) => Number(JSON.parse(request.scheduleKey!)[2]))
        .sort((left, right) => left - right);
    const original = makeHabit();
    const replacement = makeHabit({ id: 2, name: "Read", reminderTime: "20:00" });
    const handled = [{ habitId: 1, date: "2026-08-29", status: "done" }];

    for (const recordFirst of [true, false]) {
      const unchanged = makeHarness();
      unchanged.service.scheduleHabitRemindersSync([original]);
      await runDeferredReminderServiceWork(unchanged.service);
      unchanged.setRecords(handled);
      const record = () =>
        unchanged.service.scheduleHabitReminderAfterRecordChange([original], 1);
      const full = () => unchanged.service.scheduleHabitRemindersSync([original]);
      if (recordFirst) {
        record();
        full();
      } else {
        full();
        record();
      }
      await runDeferredReminderServiceWork(unchanged.service);
      assert.equal(
        unchanged.pendingSchedules().length,
        30,
        "a full sync that absorbs record changes must not use the unchanged-configuration fast path",
      );
    }

    // Full replacement must supersede an older accepted record batch before
    // either idle callback has started, including background-driven admission.
    for (const nextHabits of [[], [replacement]]) {
      const harness = makeHarness();
      harness.service.scheduleHabitRemindersSync([original]);
      await runDeferredReminderServiceWork(harness.service);
      harness.setRecords(handled);
      harness.service.scheduleHabitReminderAfterRecordChange([original], 1);
      harness.service.scheduleHabitRemindersSync(nextHabits);
      harness.service.startPendingReminderWorkBeforeBackground();
      await runDeferredReminderServiceWork(harness.service);
      assert.deepEqual(
        pendingHabitIds(harness),
        new Set(nextHabits.map((habit) => habit.id)),
        "a full snapshot must absorb older deferred record work without restoring a removed habit",
      );
      harness.setNow(new Date(2026, 7, 30, 7, 30));
      await harness.service.refreshReminderNotificationTimezone();
      harness.service.scheduleReminderNotificationLocalizationRefresh();
      await runDeferredReminderServiceWork(harness.service);
      await harness.service.setReminderNotificationsEnabled(false);
      await harness.service.setReminderNotificationsEnabled(true);
      assert.deepEqual(
        pendingHabitIds(harness),
        new Set(nextHabits.map((habit) => habit.id)),
        "foreground, localization and master-setting repair must retain the latest admitted snapshot",
      );
    }

    // A later record intent also carries the current complete habit snapshot.
    const latest = makeHarness();
    latest.service.scheduleHabitRemindersSync([original]);
    latest.service.scheduleHabitReminderAfterRecordChange([replacement], 2);
    await runDeferredReminderServiceWork(latest.service);
    assert.deepEqual(
      pendingHabitIds(latest),
      new Set([2]),
      "a deferred full sync must read the latest record-admitted habit snapshot",
    );

    const aborted = makeHarness();
    aborted.service.scheduleHabitRemindersSync([original]);
    await runDeferredReminderServiceWork(aborted.service);
    const boundary = await aborted.service.flushAndFreezePendingReminderWork();
    aborted.service.scheduleHabitReminderAfterRecordChange([original], 1);
    aborted.service.scheduleHabitRemindersSync([]);
    await boundary.release("import-aborted");
    await runDeferredReminderServiceWork(aborted.service);
    assert.equal(
      aborted.pendingSchedules().length,
      0,
      "aborted import replay must preserve full/record acceptance ownership",
    );

    for (const nextHabit of [original, replacement]) {
      const inFlight = makeHarness();
      inFlight.service.scheduleHabitRemindersSync([original]);
      await runDeferredReminderServiceWork(inFlight.service);
      inFlight.setRecords(handled);
      const oldRecordRead = inFlight.holdNextRecordRead();
      inFlight.service.scheduleHabitReminderAfterRecordChange([original], 1);
      inFlight.service.startPendingReminderWorkBeforeBackground();
      await oldRecordRead.started;
      inFlight.service.scheduleHabitRemindersSync([nextHabit]);
      inFlight.service.startPendingReminderWorkBeforeBackground();
      oldRecordRead.release();
      await runDeferredReminderServiceWork(inFlight.service);
      assert.deepEqual(
        pendingHabitIds(inFlight),
        new Set([nextHabit.id]),
        "a late running record continuation must not override a newer full snapshot",
      );
      assert.equal(
        inFlight.pendingSchedules().length,
        nextHabit.id === 1 ? 30 : 31,
        "a full sync must cover the record batch it preempts even when configuration is unchanged",
      );
      inFlight.setNow(new Date(2026, 7, 30, 7, 30));
      await inFlight.service.refreshReminderNotificationTimezone();
      assert.deepEqual(pendingHabitIds(inFlight), new Set([nextHabit.id]));
    }

    const failed = makeHarness();
    failed.service.scheduleHabitRemindersSync([original]);
    await runDeferredReminderServiceWork(failed.service);
    failed.service.scheduleHabitReminderAfterRecordChange([original], 1);
    failed.service.scheduleHabitRemindersSync([replacement]);
    failed.failCancellations();
    await runDeferredReminderServiceWork(failed.service);
    await failed.service.refreshReminderNotificationTimezone();
    assert.deepEqual(
      pendingHabitIds(failed),
      new Set([2]),
      "failed full cleanup must retry the latest snapshot after absorbing old record work",
    );

    // Capture a full read before the new durable record arrives. The follow-up
    // must survive because this full batch can no longer cover that record.
    const duringFull = makeHarness();
    const fullRead = duringFull.holdNextRecordRead();
    duringFull.service.scheduleHabitRemindersSync([original]);
    duringFull.service.startPendingReminderWorkBeforeBackground();
    await fullRead.started;
    duringFull.setRecords(handled);
    duringFull.service.scheduleHabitReminderAfterRecordChange([original], 1);
    fullRead.release();
    await runDeferredReminderServiceWork(duringFull.service);
    assert.equal(
      duringFull.pendingSchedules().length,
      30,
      "a record accepted after a running full read must receive a follow-up reconciliation",
    );
    assert.ok(
      pendingEpochs(duringFull).every((epoch) => epoch >= new Date(2026, 7, 30).getTime()),
      "the handled date must not remain pending after the full/record race",
    );

    const chronological = makeHarness();
    chronological.service.scheduleHabitRemindersSync([
      makeHabit({ reminderTime: '["18:00","08:00","12:00"]' }),
    ]);
    await runDeferredReminderServiceWork(chronological.service);
    const epochs = pendingEpochs(chronological);
    assert.equal(epochs.length, REMINDER_MAX_PER_HABIT);
    assert.equal(
      epochs.at(-1),
      new Date(2026, 8, 19, 8).getTime(),
      "the actual native plan must retain the earliest cap-boundary reminder",
    );
  }
}

function makeNativeNotificationResponse(
  identifier: string,
  habitId: number | null = 1,
): NativeNotificationResponseFixture {
  return {
    notification: {
      request: {
        identifier,
        content: {
          data:
            habitId == null
              ? { kind: "unrelated-notification" }
              : {
                  kind: "habit-reminder-v1",
                  habitId,
                },
        },
      },
    },
  };
}

function createFakeNativeNotificationsModule(options?: {
  readonly provisionalPermission?: boolean;
  readonly rejectListenerRegistration?: boolean;
  readonly shouldRejectListenerRegistration?: () => boolean;
  readonly onChannelConfigure?: () => void | Promise<void>;
  readonly onPermissionRequest?: () => void;
  readonly lastResponse?: NativeNotificationResponseFixture | null;
  readonly onListenerRegistered?: (
    listener: NativeNotificationResponseListener,
  ) => void;
  readonly onListenerRegistrationAttempt?: () => void;
  readonly onLastResponseRead?: () => void;
  readonly onLastResponseCleared?: () => void;
  readonly onListenerRemoved?: () => void;
}): ReminderNotificationsNativeModule {
  return {
    AndroidImportance: { HIGH: 4, NONE: 2 },
    AndroidNotificationVisibility: { PUBLIC: 1 },
    IosAuthorizationStatus: { PROVISIONAL: 2 },
    SchedulableTriggerInputTypes: { DATE: "date" },
    addNotificationResponseReceivedListener(listener) {
      options?.onListenerRegistrationAttempt?.();
      if (
        options?.rejectListenerRegistration ||
        options?.shouldRejectListenerRegistration?.()
      ) {
        throw new Error("listener unavailable");
      }
      options?.onListenerRegistered?.(listener);
      return {
        remove() {
          options?.onListenerRemoved?.();
        },
      };
    },
    async cancelScheduledNotificationAsync() {},
    clearLastNotificationResponse() {
      options?.onLastResponseCleared?.();
    },
    async getAllScheduledNotificationsAsync() {
      return [];
    },
    getLastNotificationResponse() {
      options?.onLastResponseRead?.();
      return options?.lastResponse ?? null;
    },
    async getPermissionsAsync() {
      return {
        granted: false,
        ios: { status: options?.provisionalPermission ? 2 : 0 },
      };
    },
    async requestPermissionsAsync() {
      options?.onPermissionRequest?.();
      return { granted: false, ios: { status: 0 } };
    },
    async scheduleNotificationAsync() {
      return "scheduled";
    },
    async setNotificationChannelAsync() {
      await options?.onChannelConfigure?.();
    },
    setNotificationHandler() {},
  };
}

function createAdapterSchedulingDependencies() {
  let sequence = 0;
  let stored: readonly string[] = [];
  return {
    createNotificationIdentifier: () => `scheduled-${++sequence}`,
    schedulingJournal: {
      async read() {
        return [...stored];
      },
      async write(identifiers: readonly string[]) {
        stored = [...identifiers];
      },
    },
  };
}

async function auditNotificationAdapterBehavior(): Promise<void> {
  let lazyLoadCount = 0;
  let fallbackOpenCount = 0;
  const listenerAdapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "android",
    async loadModule() {
      lazyLoadCount += 1;
      return createFakeNativeNotificationsModule({
        rejectListenerRegistration: true,
        lastResponse: makeNativeNotificationResponse("last-after-failure"),
      });
    },
    copy: {
      channelName: () => "Reminders",
      notificationTitle: () => "Reminder",
      notificationBody: (habitName) => habitName,
    },
  });
  assert.equal(
    lazyLoadCount,
    0,
    "constructing the adapter must not eagerly load expo-notifications",
  );
  const unsubscribe = listenerAdapter.subscribeToResponses(() => {
    fallbackOpenCount += 1;
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.equal(lazyLoadCount, 1);
  assert.equal(
    fallbackOpenCount,
    1,
    "a listener registration failure must not discard the available cold-start response",
  );
  unsubscribe();

  const responseOrder: string[] = [];
  const racedResponse = makeNativeNotificationResponse("raced-response");
  let responseListener: NativeNotificationResponseListener | null = null;
  let responseOpenCount = 0;
  let responseClearCount = 0;
  let responseRemoveCount = 0;
  const responseAdapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "android",
    async loadModule() {
      return createFakeNativeNotificationsModule({
        lastResponse: racedResponse,
        onListenerRegistered(listener) {
          responseOrder.push("listener.registered");
          responseListener = listener;
        },
        onLastResponseRead() {
          responseOrder.push("last-response.read");
          responseListener?.(racedResponse);
        },
        onLastResponseCleared() {
          responseClearCount += 1;
        },
        onListenerRemoved() {
          responseRemoveCount += 1;
        },
      });
    },
    copy: {
      channelName: () => "Reminders",
      notificationTitle: () => "Reminder",
      notificationBody: (habitName) => habitName,
    },
  });
  const unsubscribeResponses = responseAdapter.subscribeToResponses(() => {
    responseOpenCount += 1;
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.deepEqual(
    responseOrder,
    ["listener.registered", "last-response.read"],
    "the live response listener must be registered before the cold-start snapshot is read",
  );
  assert.equal(
    responseOpenCount,
    1,
    "the same response delivered live and as the cold-start snapshot must open Home once",
  );
  assert.equal(
    responseClearCount,
    1,
    "a duplicate delivery must clear the native cold-start response once",
  );

  const emitResponse = (response: NativeNotificationResponseFixture) => {
    if (!responseListener) {
      throw new Error("notification response listener was not registered");
    }
    responseListener(response);
  };
  emitResponse(racedResponse);
  assert.equal(
    responseOpenCount,
    1,
    "a repeated native callback with the same request identifier must remain idempotent",
  );
  emitResponse(makeNativeNotificationResponse("distinct-response"));
  assert.equal(
    responseOpenCount,
    2,
    "a different notification request identifier must remain independently actionable",
  );
  assert.equal(responseClearCount, 2);
  emitResponse(makeNativeNotificationResponse("shared-unrelated-id", null));
  assert.equal(
    responseOpenCount,
    2,
    "an unrelated notification response must remain ignored",
  );
  emitResponse(makeNativeNotificationResponse("shared-unrelated-id"));
  assert.equal(
    responseOpenCount,
    3,
    "an ignored response must not consume the identifier of a later valid reminder",
  );
  assert.equal(responseClearCount, 3);
  unsubscribeResponses();
  assert.equal(
    responseRemoveCount,
    1,
    "unsubscribing must still remove the registered native listener",
  );
  emitResponse(makeNativeNotificationResponse("queued-after-unsubscribe"));
  assert.equal(
    responseOpenCount,
    3,
    "a native callback already queued during unsubscribe must not navigate through a disposed owner",
  );
  assert.equal(
    responseClearCount,
    3,
    "a disposed subscription must not consume or clear a response for the next owner",
  );

  const staleAfterClearFailure = makeNativeNotificationResponse(
    "stale-after-clear-failure",
  );
  let remountOpenCount = 0;
  let remountClearAttemptCount = 0;
  const remountAdapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "android",
    async loadModule() {
      return createFakeNativeNotificationsModule({
        lastResponse: staleAfterClearFailure,
        onLastResponseCleared() {
          remountClearAttemptCount += 1;
          throw new Error("expected clear failure");
        },
      });
    },
    copy: {
      channelName: () => "Reminders",
      notificationTitle: () => "Reminder",
      notificationBody: (habitName) => habitName,
    },
  });
  const unsubscribeBeforeRemount = remountAdapter.subscribeToResponses(() => {
    remountOpenCount += 1;
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  unsubscribeBeforeRemount();
  const unsubscribeAfterRemount = remountAdapter.subscribeToResponses(() => {
    remountOpenCount += 1;
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.equal(
    remountOpenCount,
    1,
    "a cold response whose native clear failed must not reopen Home after the root subscription remounts",
  );
  assert.equal(
    remountClearAttemptCount,
    2,
    "a remount duplicate must retry the best-effort native clear without repeating navigation",
  );
  unsubscribeAfterRemount();

  const overlappingListeners: NativeNotificationResponseListener[] = [];
  let overlappingOpenCount = 0;
  let overlappingClearCount = 0;
  let overlappingRemoveCount = 0;
  const overlappingAdapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "android",
    async loadModule() {
      return createFakeNativeNotificationsModule({
        onListenerRegistered(listener) {
          overlappingListeners.push(listener);
        },
        onLastResponseCleared() {
          overlappingClearCount += 1;
        },
        onListenerRemoved() {
          overlappingRemoveCount += 1;
        },
      });
    },
    copy: {
      channelName: () => "Reminders",
      notificationTitle: () => "Reminder",
      notificationBody: (habitName) => habitName,
    },
  });
  const unsubscribeFirstOverlap = overlappingAdapter.subscribeToResponses(
    () => {
      overlappingOpenCount += 1;
    },
  );
  const unsubscribeSecondOverlap = overlappingAdapter.subscribeToResponses(
    () => {
      overlappingOpenCount += 1;
    },
  );
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.equal(
    overlappingListeners.length,
    1,
    "overlapping adapter subscribers must share one native response listener",
  );
  const overlappingResponse = makeNativeNotificationResponse(
    "overlapping-root-subscriptions",
  );
  for (const listener of overlappingListeners) {
    listener(overlappingResponse);
  }
  assert.equal(
    overlappingOpenCount,
    1,
    "overlapping root subscriptions must not navigate twice for one response",
  );
  assert.equal(
    overlappingClearCount,
    1,
    "one native delivery must clear the cold response once",
  );
  unsubscribeFirstOverlap();
  assert.equal(
    overlappingRemoveCount,
    0,
    "the shared native listener must stay installed while one subscriber remains",
  );
  assert.equal(
    overlappingListeners.length,
    1,
    "removing one adapter subscriber must not reinstall the shared native listener",
  );
  overlappingListeners[0]?.(
    makeNativeNotificationResponse("second-overlapping-owner"),
  );
  assert.equal(
    overlappingOpenCount,
    2,
    "the remaining adapter subscriber must keep receiving native responses",
  );
  unsubscribeSecondOverlap();
  assert.equal(
    overlappingRemoveCount,
    1,
    "the last adapter unsubscribe must remove the shared native listener once",
  );

  let boundedListener: NativeNotificationResponseListener | null = null;
  let boundedOpenCount = 0;
  const boundedAdapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "android",
    async loadModule() {
      return createFakeNativeNotificationsModule({
        onListenerRegistered(listener) {
          boundedListener = listener;
        },
      });
    },
    copy: {
      channelName: () => "Reminders",
      notificationTitle: () => "Reminder",
      notificationBody: (habitName) => habitName,
    },
  });
  const unsubscribeBounded = boundedAdapter.subscribeToResponses(() => {
    boundedOpenCount += 1;
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  const invokeBoundedListener =
    boundedListener as NativeNotificationResponseListener | null;
  assert.ok(invokeBoundedListener);
  for (let index = 0; index <= 64; index += 1) {
    invokeBoundedListener(
      makeNativeNotificationResponse(`bounded-response-${index}`),
    );
  }
  assert.equal(boundedOpenCount, 65);
  invokeBoundedListener(makeNativeNotificationResponse("bounded-response-0"));
  assert.equal(
    boundedOpenCount,
    65,
    "the live subscription must retain exact idempotence after the process cache reaches its bound",
  );
  unsubscribeBounded();
  const unsubscribeBoundedRemount = boundedAdapter.subscribeToResponses(() => {
    boundedOpenCount += 1;
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  const invokeBoundedRemountListener =
    boundedListener as NativeNotificationResponseListener | null;
  assert.ok(invokeBoundedRemountListener);
  invokeBoundedRemountListener(
    makeNativeNotificationResponse("bounded-response-0"),
  );
  assert.equal(
    boundedOpenCount,
    66,
    "process-level remount deduplication must be bounded instead of retaining every identifier forever",
  );
  unsubscribeBoundedRemount();

  let callbackFailureClearCount = 0;
  const callbackFailureAdapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "android",
    async loadModule() {
      return createFakeNativeNotificationsModule({
        lastResponse: makeNativeNotificationResponse("callback-failure"),
        onLastResponseCleared() {
          callbackFailureClearCount += 1;
        },
      });
    },
    copy: {
      channelName: () => "Reminders",
      notificationTitle: () => "Reminder",
      notificationBody: (habitName) => habitName,
    },
  });
  const unsubscribeCallbackFailure =
    callbackFailureAdapter.subscribeToResponses(() => {
      throw new Error("expected app callback failure");
    });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.equal(callbackFailureClearCount, 1);
  unsubscribeCallbackFailure();

  let subscriberLoadRetryCount = 0;
  let subscriberLoadRetryListener: NativeNotificationResponseListener | null =
    null;
  let subscriberLoadRetryOpenCount = 0;
  let subscriberLoadRetryRemoveCount = 0;
  const subscriberLoadRetryAdapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "android",
    async loadModule() {
      subscriberLoadRetryCount += 1;
      if (subscriberLoadRetryCount === 1) {
        throw new Error("expected subscriber module load failure");
      }
      return createFakeNativeNotificationsModule({
        onListenerRegistered(listener) {
          subscriberLoadRetryListener = listener;
        },
        onListenerRemoved() {
          subscriberLoadRetryRemoveCount += 1;
        },
      });
    },
    copy: {
      channelName: () => "Reminders",
      notificationTitle: () => "Reminder",
      notificationBody: (habitName) => habitName,
    },
  });
  const unsubscribeSubscriberLoadRetry =
    subscriberLoadRetryAdapter.subscribeToResponses(() => {
      subscriberLoadRetryOpenCount += 1;
    });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.equal(
    subscriberLoadRetryCount,
    1,
    "a response-subscriber load failure must not start an internal retry loop",
  );
  assert.equal(subscriberLoadRetryListener, null);
  assert.equal(
    await subscriberLoadRetryAdapter.configure(),
    true,
    "a later explicit configure must reload the module and repair the listener for the existing subscriber",
  );
  assert.equal(subscriberLoadRetryCount, 2);
  const invokeSubscriberLoadRetryListener =
    subscriberLoadRetryListener as NativeNotificationResponseListener | null;
  assert.ok(invokeSubscriberLoadRetryListener);
  invokeSubscriberLoadRetryListener(
    makeNativeNotificationResponse("subscriber-load-retry"),
  );
  assert.equal(subscriberLoadRetryOpenCount, 1);
  unsubscribeSubscriberLoadRetry();
  assert.equal(subscriberLoadRetryRemoveCount, 1);

  const listenerInstallRetryColdResponse = makeNativeNotificationResponse(
    "listener-install-retry-cold",
  );
  let listenerInstallAttemptCount = 0;
  let listenerInstallRetryListener: NativeNotificationResponseListener | null =
    null;
  let listenerInstallRetryOpenCount = 0;
  let listenerInstallRetryClearCount = 0;
  let listenerInstallRetryRemoveCount = 0;
  const listenerInstallRetryAdapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "android",
    async loadModule() {
      return createFakeNativeNotificationsModule({
        lastResponse: listenerInstallRetryColdResponse,
        onListenerRegistrationAttempt() {
          listenerInstallAttemptCount += 1;
        },
        shouldRejectListenerRegistration() {
          return listenerInstallAttemptCount === 1;
        },
        onListenerRegistered(listener) {
          listenerInstallRetryListener = listener;
        },
        onLastResponseCleared() {
          listenerInstallRetryClearCount += 1;
        },
        onListenerRemoved() {
          listenerInstallRetryRemoveCount += 1;
        },
      });
    },
    copy: {
      channelName: () => "Reminders",
      notificationTitle: () => "Reminder",
      notificationBody: (habitName) => habitName,
    },
  });
  const unsubscribeListenerInstallRetry =
    listenerInstallRetryAdapter.subscribeToResponses(() => {
      listenerInstallRetryOpenCount += 1;
    });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  assert.equal(
    listenerInstallAttemptCount,
    1,
    "a native listener install failure must wait for a later explicit adapter operation",
  );
  assert.equal(
    listenerInstallRetryOpenCount,
    1,
    "a transient listener install failure must still deliver the cold-start response",
  );
  assert.equal(listenerInstallRetryClearCount, 1);
  assert.equal(
    await listenerInstallRetryAdapter.configure(),
    true,
    "a later configure must retry listener installation for the retained subscriber",
  );
  assert.equal(listenerInstallAttemptCount, 2);
  assert.equal(
    listenerInstallRetryOpenCount,
    1,
    "repairing the native listener must not redeliver an already handled cold response",
  );
  assert.equal(listenerInstallRetryClearCount, 1);
  await listenerInstallRetryAdapter.configure();
  assert.equal(
    listenerInstallAttemptCount,
    2,
    "successful listener installation must stay singleton across later configuration calls",
  );
  const invokeListenerInstallRetryListener =
    listenerInstallRetryListener as NativeNotificationResponseListener | null;
  assert.ok(invokeListenerInstallRetryListener);
  invokeListenerInstallRetryListener(
    makeNativeNotificationResponse("listener-install-retry-live"),
  );
  assert.equal(listenerInstallRetryOpenCount, 2);
  assert.equal(listenerInstallRetryClearCount, 2);
  unsubscribeListenerInstallRetry();
  assert.equal(listenerInstallRetryRemoveCount, 1);

  let webLoadCount = 0;
  const webAdapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "web",
    async loadModule() {
      webLoadCount += 1;
      return createFakeNativeNotificationsModule();
    },
    copy: {
      channelName: () => "Reminders",
      notificationTitle: () => "Reminder",
      notificationBody: (habitName) => habitName,
    },
  });
  assert.equal(await webAdapter.configure(), false);
  assert.equal(await webAdapter.configure(), false);
  assert.equal(webLoadCount, 0);

  let transientLoadCount = 0;
  const transientLoadAdapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "android",
    async loadModule() {
      transientLoadCount += 1;
      if (transientLoadCount === 1) {
        throw new Error("expected transient module load failure");
      }
      return createFakeNativeNotificationsModule();
    },
    copy: {
      channelName: () => "Reminders",
      notificationTitle: () => "Reminder",
      notificationBody: (habitName) => habitName,
    },
  });
  const sharedTransientLoad = await Promise.allSettled([
    transientLoadAdapter.configure(),
    transientLoadAdapter.configure(),
  ]);
  assert.deepEqual(
    sharedTransientLoad.map((result) => result.status),
    ["rejected", "rejected"],
    "concurrent configure calls must share one transient loader rejection",
  );
  assert.equal(
    transientLoadCount,
    1,
    "a failed configure attempt must not create an internal retry storm",
  );
  assert.equal(
    await transientLoadAdapter.configure(),
    true,
    "the next explicit configure must retry a transient module load in the same process",
  );
  assert.equal(transientLoadCount, 2);

  let transientChannelLoadCount = 0;
  let transientChannelConfigureCount = 0;
  const transientChannelAdapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "android",
    async loadModule() {
      transientChannelLoadCount += 1;
      return createFakeNativeNotificationsModule({
        onChannelConfigure() {
          transientChannelConfigureCount += 1;
          if (transientChannelConfigureCount === 1) {
            throw new Error("expected transient channel configure failure");
          }
        },
      });
    },
    copy: {
      channelName: () => "Reminders",
      notificationTitle: () => "Reminder",
      notificationBody: (habitName) => habitName,
    },
  });
  await assert.rejects(
    transientChannelAdapter.configure(),
    /transient channel configure failure/,
  );
  assert.equal(
    transientChannelConfigureCount,
    1,
    "a failed channel configuration must wait for an explicit retry",
  );
  assert.equal(
    await transientChannelAdapter.configure(),
    true,
    "the next explicit configure must retry transient channel setup in the same process",
  );
  assert.equal(
    transientChannelLoadCount,
    1,
    "a configuration failure must retain the successfully loaded native module",
  );
  assert.equal(transientChannelConfigureCount, 2);

  let permissionRequests = 0;
  const provisionalAdapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "ios",
    async loadModule() {
      return createFakeNativeNotificationsModule({
        provisionalPermission: true,
        onPermissionRequest: () => {
          permissionRequests += 1;
        },
      });
    },
    copy: {
      channelName: () => "Reminders",
      notificationTitle: () => "Reminder",
      notificationBody: (habitName) => habitName,
    },
  });
  assert.equal(await provisionalAdapter.hasPermission(), true);
  assert.equal(await provisionalAdapter.requestPermission(), true);
  assert.equal(
    provisionalAdapter.pendingReminderLimit,
    IOS_PENDING_REMINDER_LIMIT,
    "the iOS adapter must publish Apple's per-application pending reminder cap",
  );
  assert.equal(
    listenerAdapter.pendingReminderLimit,
    ANDROID_PENDING_REMINDER_LIMIT,
    "the Android adapter must bound pending reminders to its native alarm budget",
  );
  assert.equal(
    permissionRequests,
    0,
    "iOS provisional authorization must remain sufficient without a prompt",
  );
}

async function auditAndroidReminderWorkAdmission(): Promise<void> {
  for (const habitCount of [2, 17]) {
    const harness = createReminderServiceHarness({
      pendingReminderLimit: ANDROID_PENDING_REMINDER_LIMIT,
      preserveScheduledState: true,
    });
    const habits = Array.from({ length: habitCount }, (_, index) => makeHabit({ id: index + 1 }));
    harness.setNow(new Date(2029, 2, 8, 7, 30));
    harness.service.scheduleHabitRemindersSync(habits);
    await runDeferredReminderServiceWork(harness.service);
    const before = {
      scheduled: harness.scheduled.length,
      cancelled: harness.cancelled.length,
      recordReads: harness.recordReadCount,
      listReads: harness.scheduledListReadCount,
      yields: harness.yieldCount,
    };
    harness.setRecords([{ habitId: 1, date: "2029-03-08", status: "done" }]);
    for (let index = 0; index < 100; index += 1) {
      harness.service.scheduleHabitReminderAfterRecordChange(habits, 1);
    }
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(harness.scheduled.length, before.scheduled);
    assert.equal(harness.cancelled.length, before.cancelled, "record work must wait for the UI admission boundary");
    await runDeferredReminderServiceWork(harness.service);
    assert.equal(harness.recordReadCount - before.recordReads, 1);
    assert.equal(harness.scheduledListReadCount - before.listReads, 1);
    assert.equal(harness.cancelled.length - before.cancelled, 1);
    assert.equal(harness.scheduled.length - before.scheduled, habitCount === 17 ? 1 : 0);
    assert.ok(harness.yieldCount - before.yields <= habitCount + 6);
    assert.equal(harness.maxNativeInFlight, 1);
    assert.equal(harness.permissionRequestCount, 0);
    const settledEvents = harness.nativeEvents.length;
    await runDeferredReminderServiceWork(harness.service);
    assert.equal(harness.nativeEvents.length, settledEvents, "settled reminder work must not leave another drain behind");
  }
}

async function auditReminderPermissionStatus(): Promise<void> {
  const originalWarn = console.warn;
  const permissionWarnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => { permissionWarnings.push(args); };
  try {
  let nextStatus: ReminderPermissionStatus = "denied";
  let readFailure = false;
  let openFailure = false;
  let reads = 0;
  let opens = 0;
  const status = createReminderPermissionStatusStore({
    async readPermissionStatus() {
      reads += 1;
      if (readFailure) throw new Error("Permission read failed");
      return nextStatus;
    },
    async openSystemSettings() {
      opens += 1;
      if (openFailure) throw new Error("Settings launch failed");
    },
  });
  assert.equal(status.getSnapshot(), "unknown");
  status.refreshIfObserved();
  assert.equal(reads, 0, "unobserved permission state must not create background reads");
  let notifications = 0;
  const unsubscribe = status.subscribe(() => { notifications += 1; });
  for (const expected of ["denied", "granted", "undetermined", "unavailable"] as const) {
    nextStatus = expected;
    await status.refresh();
    assert.equal(status.getSnapshot(), expected);
  }
  readFailure = true;
  await status.refresh();
  assert.equal(status.getSnapshot(), "error", "read failure must never impersonate denied permission");
  await status.refresh();
  assert.equal(permissionWarnings.length, 1, "repeated permission read failures must emit one warning per error transition");
  readFailure = false;
  nextStatus = "granted";
  await status.refresh();
  const beforeSameStatus = notifications;
  await status.refresh();
  assert.equal(notifications, beforeSameStatus);
  openFailure = true;
  assert.equal(await status.openSystemSettings(), false);
  assert.equal(status.getSnapshot(), "error");
  assert.equal(permissionWarnings.length, 2);
  openFailure = false;
  assert.equal(await status.openSystemSettings(), true);
  assert.equal(opens, 2);
  await status.refresh();
  assert.equal(status.getSnapshot(), "granted");
  unsubscribe();
  const beforeUnobserved = reads;
  status.refreshIfObserved();
  assert.equal(reads, beforeUnobserved);

  let resolveOldRead!: (value: ReminderPermissionStatus) => void;
  let oldRead = true;
  let rejectOldOpen!: (error: Error) => void;
  const latest = createReminderPermissionStatusStore({
    readPermissionStatus() {
      if (oldRead) {
        oldRead = false;
        return new Promise((resolve) => { resolveOldRead = resolve; });
      }
      return Promise.resolve("granted");
    },
    openSystemSettings() {
      return new Promise((_, reject) => { rejectOldOpen = reject; });
    },
  });
  const old = latest.refresh();
  await latest.refresh();
  resolveOldRead("denied");
  await old;
  assert.equal(latest.getSnapshot(), "granted", "late reads must not restore obsolete permission state");
  const opening = latest.openSystemSettings();
  assert.equal(latest.openSystemSettings(), opening, "rapid settings taps must share one native launch");
  await latest.refresh();
  rejectOldOpen(new Error("Late settings failure"));
  assert.equal(await opening, false);
  assert.equal(latest.getSnapshot(), "granted", "late settings errors must not overwrite a newer permission read");
  assert.equal(permissionWarnings.length, 2, "stale permission failures must not emit current-state warnings");

  let permissionRequests = 0;
  const native = createFakeNativeNotificationsModule({ onPermissionRequest: () => { permissionRequests += 1; } });
  const adapter = createReminderNotificationAdapter({
    ...createAdapterSchedulingDependencies(),
    platform: "android",
    loadModule: async () => native,
    copy: { channelName: () => "Reminders", notificationTitle: () => "Reminder", notificationBody: (name) => name },
  });
  for (const expected of ["denied", "undetermined", "granted"] as const) {
    native.getPermissionsAsync = async () => ({ granted: expected === "granted", status: expected });
    assert.equal(await adapter.readPermissionStatus(), expected);
  }
  let channelImportance: number | undefined = native.AndroidImportance.NONE;
  native.getNotificationChannelAsync = async (identifier) => {
    assert.equal(identifier, "habit-reminders");
    return channelImportance == null ? null : { importance: channelImportance };
  };
  assert.equal(await adapter.readPermissionStatus(), "denied", "a blocked reminder channel has its own presentation state");
  assert.equal(await adapter.hasPermission(), true, "the channel setting must not alter the app-level scheduling permission");
  channelImportance = undefined;
  assert.equal(await adapter.readPermissionStatus(), "granted", "a channel not created yet is not blocked");
  native.getPermissionsAsync = async () => { throw new Error("Native permission unavailable"); };
  await assert.rejects(adapter.readPermissionStatus(), /Native permission unavailable/);
  assert.equal(permissionRequests, 0);

  let refreshes = 0;
  const observed = withReminderPermissionStatusRefresh(adapter, () => { refreshes += 1; });
  const nativePermissionFailure = new Error("Permission request failed");
  await assert.rejects(observed.requestPermission(), /Native permission unavailable/);
  assert.equal(refreshes, 1);
  native.getPermissionsAsync = async () => ({ granted: false, status: "denied" });
  assert.equal(await observed.requestPermission(), false);
  assert.equal(refreshes, 2);
  native.requestPermissionsAsync = async () => { throw nativePermissionFailure; };
  await assert.rejects(observed.requestPermission(), (error) => error === nativePermissionFailure);
  assert.equal(refreshes, 3);

  const notice = readProjectFile("src/features/reminders/components/ReminderPermissionNotice.tsx");
  assert.match(notice, /status !== "denied" && status !== "error"/);
  assert.match(notice, /status === "denied"[\s\S]*"reminderScreen.permissionBlocked"[\s\S]*"reminderScreen.permissionUnavailable"/);
  assert.match(notice, /if \(!observePermission\) return;[\s\S]*AppState\.addEventListener\("change"[\s\S]*state === "active"/);
  assert.match(notice, /disabled=\{!observePermission\}/);
  assert.doesNotMatch(notice, /requestPermission|getPermissionsAsync|useSettingsStore/);
  const settingsSource = readProjectFile("app/settings/index.tsx");
  assert.match(settingsSource, /\{value \? \([\s\S]{0,160}ReminderPermissionNotice observePermission=\{focused\}/);
  assert.match(reminderScreenSource, /\{enabled \? \([\s\S]{0,80}ReminderPermissionNotice observePermission=\{visible\}/);
  } finally {
    console.warn = originalWarn;
  }
}

async function auditReminderSchedulingJournal(): Promise<void> {
  type NativeRequest = Parameters<ReminderNotificationsNativeModule["scheduleNotificationAsync"]>[0];
  const requests = new Map<string, { identifier: string; content: NativeRequest["content"] }>();
  let persisted: readonly string[] | null = [];
  let rejectNativeSchedule = true;
  let rejectNativeCancel = false;
  let rejectJournalRead = false;
  let rejectJournalClear = false;
  let permissionRequests = 0;
  let scheduled = 0;
  let sequence = 0;
  const cancelled: string[] = [];
  const nativeError = new Error("Native alarm admission failed");
  const journalError = new Error("Journal update failed");
  const journal: ReminderSchedulingJournal = {
    async read() {
      if (rejectJournalRead) throw journalError;
      return persisted == null ? null : [...persisted];
    },
    async write(identifiers) {
      if (rejectJournalClear && identifiers.length === 0) throw journalError;
      persisted = [...identifiers];
    },
  };
  const native = createFakeNativeNotificationsModule();
  native.getAllScheduledNotificationsAsync = async () => [...requests.values()];
  native.requestPermissionsAsync = async () => {
    permissionRequests += 1;
    return { granted: true };
  };
  native.scheduleNotificationAsync = async (request) => {
    assert.deepEqual(persisted, [request.identifier], "write-ahead identity must precede native admission");
    scheduled += 1;
    requests.set(request.identifier, { identifier: request.identifier, content: request.content });
    if (rejectNativeSchedule) throw nativeError;
    return request.identifier;
  };
  native.cancelScheduledNotificationAsync = async (identifier) => {
    if (rejectNativeCancel) throw new Error("Native cancellation failed");
    cancelled.push(identifier);
    requests.delete(identifier);
  };
  const createAdapter = () => createReminderNotificationAdapter({
    platform: "android",
    loadModule: async () => native,
    createNotificationIdentifier: () => `request-${++sequence}`,
    schedulingJournal: journal,
    copy: { channelName: () => "Reminders", notificationTitle: () => "Reminder", notificationBody: (name) => name },
  });
  const input = { habitId: 9, habitName: "Practice", date: new Date(2029, 2, 8, 11, 0) };
  const adapter = createAdapter();
  await assert.rejects(adapter.scheduleHabitReminder(input), (error) => error === nativeError);
  assert.equal(requests.size, 0);
  assert.deepEqual(persisted, []);
  assert.equal((await adapter.listScheduledHabitReminders()).size, 0);

  rejectNativeCancel = true;
  await assert.rejects(adapter.scheduleHabitReminder(input), (error) => error === nativeError);
  assert.equal(requests.size, 1);
  assert.deepEqual(persisted, ["request-2"]);
  await assert.rejects(adapter.listScheduledHabitReminders(), /Native cancellation failed/);
  assert.equal(requests.size, 1, "uncertain native requests must not be published as valid");
  const restarted = createAdapter();
  await assert.rejects(restarted.listScheduledHabitReminders(), /Native cancellation failed/);
  rejectNativeCancel = false;
  assert.equal((await restarted.listScheduledHabitReminders()).size, 0);
  assert.deepEqual(persisted, []);

  rejectNativeSchedule = false;
  rejectJournalClear = true;
  await assert.rejects(restarted.scheduleHabitReminder(input), (error) => error === journalError);
  assert.equal(requests.size, 1, "native acceptance followed by journal failure retains its recovery identity");
  assert.deepEqual(persisted, ["request-3"]);
  rejectJournalClear = false;
  const afterAcceptedRestart = createAdapter();
  assert.equal((await afterAcceptedRestart.listScheduledHabitReminders()).size, 0);
  assert.ok(cancelled.includes("request-3"));
  await afterAcceptedRestart.scheduleHabitReminder(input);
  assert.equal((await afterAcceptedRestart.listScheduledHabitReminders()).get(9)?.length, 1);
  assert.deepEqual(persisted, []);

  const foreignRequest = {
    identifier: "foreign-request",
    content: { data: { kind: "unrelated" } },
  } as unknown as { identifier: string; content: NativeRequest["content"] };
  requests.set(foreignRequest.identifier, foreignRequest);
  persisted = null;
  const afterCorruption = createAdapter();
  assert.equal((await afterCorruption.listScheduledHabitReminders()).size, 0);
  assert.deepEqual([...requests.keys()], ["foreign-request"]);
  assert.ok(!cancelled.includes("foreign-request"));
  assert.deepEqual(persisted, []);

  persisted = ["foreign-request"];
  assert.equal((await createAdapter().listScheduledHabitReminders()).size, 0);
  assert.deepEqual([...requests.keys()], ["foreign-request"]);
  assert.ok(!cancelled.includes("foreign-request"), "valid journal syntax must not authorize cancellation of a foreign native request");
  assert.deepEqual(persisted, []);

  rejectJournalRead = true;
  const readFailure = createAdapter();
  const scheduledBeforeReadFailure = scheduled;
  await assert.rejects(readFailure.scheduleHabitReminder(input), (error) => error === journalError);
  assert.equal(scheduled, scheduledBeforeReadFailure);
  rejectJournalRead = false;
  await readFailure.scheduleHabitReminder(input);
  assert.deepEqual(persisted, []);
  assert.equal(permissionRequests, 0, "journal recovery must never request notification permission");

  let heldNativeResolve!: () => void;
  let heldNativeStarted!: () => void;
  const heldNativeStart = new Promise<void>((resolve) => { heldNativeStarted = resolve; });
  const heldNative = new Promise<void>((resolve) => { heldNativeResolve = resolve; });
  const scheduleNormally = native.scheduleNotificationAsync;
  let holdFirst = true;
  native.scheduleNotificationAsync = async (request) => {
    if (holdFirst) {
      holdFirst = false;
      heldNativeStarted();
      await heldNative;
    }
    return scheduleNormally(request);
  };
  const serial = createAdapter();
  const first = serial.scheduleHabitReminder(input);
  await heldNativeStart;
  const second = serial.scheduleHabitReminder({ ...input, habitId: 10 });
  await Promise.resolve();
  const firstJournal = await journal.read();
  const firstIdentifier = firstJournal?.[0];
  assert.ok(firstIdentifier);
  assert.equal(firstJournal?.length, 1);
  heldNativeResolve();
  await Promise.all([first, second]);
  assert.deepEqual(persisted, []);
  assert.notEqual(sequence, Number(firstIdentifier?.slice("request-".length)), "later scheduling must get its own journal identity");

  let storedFile: string | null = null;
  let fileReadFailure = false;
  let fileWriteFailure = false;
  let oversized = false;
  const fileJournal = createReminderSchedulingJournal(async () => ({
    documentDirectory: "file:///app/",
    async getInfoAsync() { return { exists: storedFile != null, size: oversized ? 200_000 : storedFile?.length ?? 0 }; },
    async readAsStringAsync() {
      if (fileReadFailure) throw journalError;
      return storedFile ?? "";
    },
    async writeAsStringAsync(_uri, value) {
      if (fileWriteFailure) throw journalError;
      storedFile = value;
    },
  }));
  assert.deepEqual(await fileJournal.read(), []);
  await fileJournal.write(["pending-a"]);
  assert.deepEqual(await fileJournal.read(), ["pending-a"]);
  storedFile = '["pending-a","pending-a"]';
  assert.deepEqual(await fileJournal.read(), ["pending-a"]);
  for (const invalid of ["", "{", "null", '[null]', '[""]']) {
    storedFile = invalid;
    assert.equal(await fileJournal.read(), null);
  }
  storedFile = "[]";
  oversized = true;
  assert.equal(await fileJournal.read(), null);
  oversized = false;
  fileReadFailure = true;
  await assert.rejects(fileJournal.read(), (error) => error === journalError);
  fileReadFailure = false;
  fileWriteFailure = true;
  await assert.rejects(fileJournal.write(["pending-b"]), (error) => error === journalError);
  const unavailable = createReminderSchedulingJournal(async () => ({
    documentDirectory: null,
    async getInfoAsync() { return { exists: false }; },
    async readAsStringAsync() { return ""; },
    async writeAsStringAsync() {},
  }));
  await assert.rejects(unavailable.read(), /storage is unavailable/);
}

async function auditAlarmRecoveryAfterProcessRestart(): Promise<void> {
  type Request = Parameters<ReminderNotificationsNativeModule["scheduleNotificationAsync"]>[0];
  const native = createFakeNativeNotificationsModule();
  const requests = new Map<string, Request>();
  const alarms = new Set<string>();
  const replays: string[] = [];
  const cancelled: string[] = [];
  let markerPresent = false;
  let markerReads = 0;
  let markerWrites = 0;
  let unknownIdentifierUses = 0;
  let issuedIdentifier = 0;
  let grant = true;
  let failReplay = false;
  let now = new Date(2031, 4, 20, 7);
  const habit = makeHabit({ reminderTime: '["08:00","18:00"]' });
  const orphan = makeHabit({ id: 8 });
  let records: { habitId: number; date: string; status: string }[] = [];
  const persistedJournal = createAdapterSchedulingDependencies();
  native.getAllScheduledNotificationsAsync = async () => [
    { identifier: "other-notification", content: { data: { kind: "other" } } },
    ...requests.values(),
  ];
  native.getPermissionsAsync = async () => ({ granted: grant });
  native.scheduleNotificationAsync = async (request) => {
    if (requests.has(request.identifier)) {
      replays.push(request.identifier);
      if (failReplay) throw new Error("Cannot restore alarm");
    }
    if (!request.identifier.startsWith("reminder-")) unknownIdentifierUses += 1;
    assert.ok(request.trigger.date.getTime() > now.getTime(), "recovery must never schedule an elapsed alarm again");
    requests.set(request.identifier, request);
    alarms.add(request.identifier);
    return request.identifier;
  };
  native.cancelScheduledNotificationAsync = async (identifier) => {
    cancelled.push(identifier);
    requests.delete(identifier);
    alarms.delete(identifier);
  };
  const restart = () => {
    const notifications = createReminderNotificationAdapter({
      ...persistedJournal,
      platform: "android",
      loadModule: async () => native,
      createNotificationIdentifier: () => `reminder-${++issuedIdentifier}`,
      alarmMarker: {
        async isPresent() {
          markerReads += 1;
          return markerPresent;
        },
        async markPresent() {
          assert.equal(alarms.size, requests.size, "the marker must not be armed before the full plan is admitted");
          markerWrites += 1;
          markerPresent = true;
        },
      },
      copy: { channelName: () => "Reminders", notificationTitle: () => "Reminder", notificationBody: (name) => name },
    });
    return createReminderService({
      snapshot: { async readSnapshot() { return { habits: [habit], notificationsEnabled: true }; } },
      dayRecords: { async readByHabitIds() { return records; } },
      notifications,
      workScheduling: {
        scheduleAfterUiSettles: createManualUiScheduler().schedule,
        isAppActive: () => true,
        async yieldToUi() {},
      },
      clock: { now: () => now, timezoneSignature: () => "local-zone" },
    });
  };
  const synchronize = async (service: ReminderService, habits = [habit]) => {
    service.scheduleHabitRemindersSync(habits);
    await runDeferredReminderServiceWork(service);
  };

  const initial = restart();
  await initial.warmupHabitReminders();
  assert.equal(markerReads, 0, "native alarm recovery must not participate in startup warmup");
  await synchronize(initial, [habit, orphan]);
  assert.equal(markerWrites, 1);
  assert.ok(requests.size > 60);
  assert.deepEqual(replays, []);

  await synchronize(restart(), [habit, orphan]);
  assert.equal(markerReads, 2, "normal process eviction must check the marker once");
  assert.equal(markerWrites, 1);
  assert.deepEqual(replays, [], "ordinary process relaunch must not rewrite any alarm");

  alarms.clear();
  markerPresent = false;
  now = new Date(2031, 4, 20, 9);
  const oldRequests = [...requests.values()];
  const obsolete = oldRequests.filter((request) =>
    request.content.data.habitId === orphan.id ||
    request.trigger.date.getTime() <= now.getTime(),
  ).map((request) => request.identifier);
  const expected = oldRequests.filter((request) => !obsolete.includes(request.identifier))
    .map((request) => request.identifier);
  grant = false;
  const process = restart();
  await synchronize(process);
  assert.deepEqual([...alarms], []);
  assert.equal(markerWrites, 1, "denial must not acknowledge recovery");
  assert.deepEqual(new Set(cancelled), new Set(obsolete), "obsolete requests are removed even with permission denied");

  grant = true;
  await process.refreshReminderNotificationTimezone();
  assert.equal(markerReads, 3);
  assert.equal(markerWrites, 2, "complete replay must acknowledge the restored alarms");
  assert.deepEqual(new Set(replays), new Set(expected), "future matching alarms must be restored with their existing identifiers");
  assert.deepEqual(new Set(alarms), new Set(expected));
  assert.equal(issuedIdentifier, oldRequests.length);
  assert.equal(unknownIdentifierUses, 0);

  alarms.clear();
  markerPresent = false;
  replays.length = 0;
  failReplay = true;
  const interrupted = restart();
  await synchronize(interrupted);
  assert.equal(markerWrites, 2, "a failed replay must leave the plan unacknowledged");
  assert.ok(replays.length > 0);
  failReplay = false;
  records = [{ habitId: habit.id, date: "2031-05-20", status: "done" }];
  await interrupted.refreshReminderNotificationTimezone();
  assert.equal(markerWrites, 3);
  assert.deepEqual(new Set(alarms), new Set(requests.keys()));
  assert.ok([...requests.values()].every((request) => request.content.data.date > "2031-05-20"), "retry must respect records committed after the failed attempt");
}

async function auditReminderRecordQueryWindow(): Promise<void> {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE day_records (
      habit_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      status TEXT NOT NULL,
      PRIMARY KEY (habit_id, date)
    )`);
    const insert = db.prepare("INSERT INTO day_records VALUES (?, ?, ?)");
    insert.run(1, "2032-02-15", "done");
    insert.run(1, "2032-03-04", "minimum");
    insert.run(1, "2032-04-10", "skipped");
    insert.run(900, "2032-03-04", "done");
    insert.run(901, "2032-03-04", "done");
    const queries: [string, (number | string)[]][] = [];
    const readByHabitIds = loadSourceCallableForAudit<ReminderDayRecordReadPort["readByHabitIds"]>(
      reminderRepositorySource, "readByHabitIds", {
        REMINDER_QUERY_HABIT_CHUNK_SIZE: 800,
        runtimeDb: {
          async getAll(sql: string, params: (number | string)[]) {
            queries.push([sql, params]);
            return db.prepare(sql).all(...params);
          },
        },
      },
    );
    const selected = await readByHabitIds(
      [...Array.from({ length: 800 }, (_, index) => index + 1), 900],
      "2032-03-04",
      "2032-04-10",
    );
    assert.equal(queries.length, 2, "the bounds must apply to every SQL chunk");
    assert.deepEqual(Array.from(selected, ({ habitId, date }) => [habitId, date]), [
      [1, "2032-03-04"],
      [1, "2032-04-10"],
      [900, "2032-03-04"],
    ]);

    const now = new Date(2032, 2, 10, 7);
    const habit = makeHabit({
      startDate: "2032-01-01",
      repeatSchedule: { type: "daily" },
      scheduleHistory: [
        { effectiveFrom: "2032-01-01", startDate: "2032-01-01", repeatSchedule: { type: "interval", every: 32, fromCompletion: true } },
        { effectiveFrom: "2032-04-01", startDate: "2032-04-01", repeatSchedule: { type: "daily" } },
      ],
    });
    const native = createFakeNativeNotificationsModule();
    const scheduled: Date[] = [];
    native.getPermissionsAsync = async () => ({ granted: true });
    native.scheduleNotificationAsync = async (request) => {
      scheduled.push(request.trigger.date);
      return request.identifier;
    };
    const service = createReminderService({
      snapshot: { async readSnapshot() { return { habits: [habit], notificationsEnabled: true }; } },
      dayRecords: { readByHabitIds },
      notifications: createReminderNotificationAdapter({
        ...createAdapterSchedulingDependencies(),
        platform: "android",
        loadModule: async () => native,
        copy: { channelName: () => "Reminders", notificationTitle: () => "Reminder", notificationBody: (name) => name },
      }),
      workScheduling: {
        scheduleAfterUiSettles: createManualUiScheduler().schedule,
        isAppActive: () => true,
        async yieldToUi() {},
      },
      clock: { now: () => now, timezoneSignature: () => "local-zone" },
    });
    service.scheduleHabitRemindersSync([habit]);
    await runDeferredReminderServiceWork(service);
    assert.deepEqual(Array.from(queries.at(-1)![1]), [1, "2032-02-07", "2032-04-09"]);
    assert.equal(scheduled.at(0)?.getTime(), new Date(2032, 3, 1, 8).getTime(), "records in the preceding schedule version must still affect the current plan");
    assert.equal(scheduled.length, 9);
  } finally {
    db.close();
  }
}

async function auditDeferredReminderCoordinator(): Promise<void> {
  {
    const ui = createManualUiScheduler();
    const calls: string[] = [];
    const coordinator = new DeferredReminderWorkCoordinator({
      scheduleAfterUiSettles: ui.schedule,
      isAppActive: () => true,
      async runFullSync() {
        calls.push("full");
      },
      async runRecordSync(habitIds) {
        calls.push(`record:${habitIds.join(",")}`);
      },
      async runLocalizationRefresh() {
        calls.push("localization");
      },
      onError(_operation, error) {
        throw error;
      },
    });

    coordinator.scheduleFullSync();
    coordinator.scheduleFullSync();
    coordinator.scheduleRecordSync(7);
    coordinator.scheduleRecordSync(7);
    coordinator.scheduleRecordSync(8);
    coordinator.scheduleLocalizationRefresh();
    coordinator.scheduleLocalizationRefresh();

    assert.equal(
      ui.scheduled.length,
      3,
      "a deferred full sync covers record work while localization reschedules its callback",
    );
    await coordinator.flushAndWait();
    assert.deepEqual(calls, ["full", "localization"]);
    assert.equal(
      ui.scheduled.every((entry) => entry.cancelled),
      true,
      "an import fence must cancel every still-deferred UI callback",
    );

    let releaseFirstRecordRun!: () => void;
    const firstRecordRunPending = new Promise<void>((resolve) => {
      releaseFirstRecordRun = resolve;
    });
    const inFlightUi = createManualUiScheduler();
    const inFlightCalls: string[] = [];
    let recordRunCount = 0;
    const inFlightCoordinator = new DeferredReminderWorkCoordinator({
      scheduleAfterUiSettles: inFlightUi.schedule,
      isAppActive: () => true,
      async runFullSync() {},
      async runRecordSync(habitIds) {
        recordRunCount += 1;
        inFlightCalls.push(`record:${habitIds.join(",")}`);
        if (recordRunCount === 1) await firstRecordRunPending;
      },
      async runLocalizationRefresh() {},
      onError(_operation, error) {
        throw error;
      },
    });
    inFlightCoordinator.scheduleRecordSync(1);
    inFlightCoordinator.startAcceptedWorkNow();
    await Promise.resolve();
    inFlightCoordinator.scheduleRecordSync(1);
    inFlightCoordinator.scheduleRecordSync(2);
    assert.equal(
      inFlightUi.scheduled.length,
      1,
      "record changes accepted in flight must not create parallel idle callbacks",
    );
    assert.deepEqual(
      inFlightCalls,
      ["record:1"],
      "record work accepted during an active native batch must not start concurrently",
    );
    releaseFirstRecordRun();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(
      inFlightUi.scheduled.length,
      2,
      "a pending user-driven record batch must receive a fresh UI-idle admission after the active batch",
    );
    await inFlightCoordinator.flushAndWait();
    assert.deepEqual(
      inFlightCalls,
      ["record:1", "record:1,2"],
      "record work accepted in flight must collapse to unique habit IDs",
    );

    const failedWriteRepairUi = createManualUiScheduler();
    const failedWriteRepairCalls: string[] = [];
    const failedWriteRepairCoordinator =
      new DeferredReminderWorkCoordinator({
        scheduleAfterUiSettles: failedWriteRepairUi.schedule,
        isAppActive: () => true,
        async runFullSync() {},
        async runRecordSync(habitIds) {
          failedWriteRepairCalls.push(
            `record:${habitIds.join(",")}`,
          );
        },
        async runLocalizationRefresh() {},
        onError(_operation, error) {
          throw error;
        },
      });
    // Exact recovery race: an older mark/unmark reached SQLite but skipped its
    // reminder side effect after being superseded; each latest intent then
    // failed and reloaded authoritative records before requesting this repair.
    failedWriteRepairCoordinator.scheduleRecordSync(7);
    failedWriteRepairCoordinator.scheduleRecordSync(7);
    assert.equal(
      failedWriteRepairUi.scheduled.length,
      1,
      "failed latest mark/unmark recovery must share one deferred admission",
    );
    await failedWriteRepairCoordinator.flushAndWait();
    assert.deepEqual(
      failedWriteRepairCalls,
      ["record:7"],
      "authoritative failed-write repairs must share one habit admission",
    );
  }
}

async function auditBackgroundReminderAdmission(): Promise<void> {
  const ui = createManualUiScheduler();
  const calls: string[] = [];
  let appActive = true;
  const errors: unknown[] = [];
  const coordinator = new DeferredReminderWorkCoordinator({
    scheduleAfterUiSettles: ui.schedule,
    isAppActive: () => appActive,
    async runFullSync() {
      calls.push("full");
    },
    async runRecordSync(habitIds) {
      calls.push(`record:${habitIds.join(",")}`);
    },
    async runLocalizationRefresh() {
      calls.push("localization");
    },
    onError(_operation, error) {
      errors.push(error);
    },
  });

  coordinator.scheduleFullSync();
  assert.equal(ui.scheduled.length, 1);
  appActive = false;
  coordinator.startAcceptedWorkNow();
  await coordinator.flushAndWait();
  assert.deepEqual(calls, ["full"]);
  assert.equal(
    ui.scheduled[0]?.cancelled,
    true,
    "background transition must cancel the frame-dependent callback",
  );

  coordinator.scheduleRecordSync(9);
  coordinator.scheduleLocalizationRefresh();
  await coordinator.flushAndWait();
  assert.deepEqual(calls, ["full", "record:9", "localization"]);
  assert.equal(
    ui.scheduled.length,
    1,
    "work accepted after background must start without a RAF dependency",
  );

  const synchronousFailure = new DeferredReminderWorkCoordinator({
    scheduleAfterUiSettles: ui.schedule,
    isAppActive: () => false,
    runFullSync() {
      throw new Error("registration failed");
    },
    async runRecordSync() {},
    async runLocalizationRefresh() {},
    onError(_operation, error) {
      errors.push(error);
    },
  });
  synchronousFailure.scheduleFullSync();
  await synchronousFailure.flushAndWait();
  assert.equal(
    errors.length,
    1,
    "synchronous native adapter failures must reach the owned error boundary",
  );
}

async function auditReminderReplacementGate(): Promise<void> {
  const errors: unknown[] = [];
  const gate = new ReminderReplacementGate((error) => errors.push(error));

  let finishRunning!: () => void;
  const runningDone = new Promise<void>((resolve) => {
    finishRunning = resolve;
  });
  const calls: string[] = [];
  const alreadyRunning = gate.run(async () => {
    calls.push("running:start");
    await runningDone;
    calls.push("running:end");
  });
  const boundary = gate.enter();
  const waited = gate.waitForRunning().then(() => calls.push("waited"));
  gate.schedule(async () => {
    calls.push("buffered:abort");
  });
  await Promise.resolve();
  assert.deepEqual(calls, ["running:start"]);
  finishRunning();
  await Promise.all([alreadyRunning, waited]);
  assert.deepEqual(calls, ["running:start", "running:end", "waited"]);
  await gate.release(boundary, "import-aborted");
  assert.deepEqual(calls, [
    "running:start",
    "running:end",
    "waited",
    "buffered:abort",
  ]);

  const committedBoundary = gate.enter();
  const discarded = gate.run(async () => {
    calls.push("buffered:committed");
  });
  await gate.release(committedBoundary, "import-committed");
  await discarded;
  assert.equal(
    calls.includes("buffered:committed"),
    false,
    "post-boundary old reminder work must be discarded after committed import",
  );
  assert.deepEqual(errors, []);

  const first = gate.enter();
  assert.throws(
    () => gate.enter(),
    /already active/,
    "overlapping imports must not create ambiguous reminder boundaries",
  );
  await gate.release(first, "import-committed");
}

async function auditQuiescentFreezeHasNoAdmissionGap(): Promise<void> {
  const ui = createManualUiScheduler();
  const calls: string[] = [];
  const gate = new ReminderReplacementGate((error) => {
    throw error;
  });
  const coordinator = new DeferredReminderWorkCoordinator({
    scheduleAfterUiSettles: ui.schedule,
    isAppActive: () => true,
    async runFullSync() {
      await gate.run(async () => {
        calls.push("full");
      });
    },
    async runRecordSync() {},
    async runLocalizationRefresh() {},
    onError(_operation, error) {
      throw error;
    },
  });

  coordinator.scheduleFullSync();
  let boundary: ReturnType<ReminderReplacementGate["enter"]> | null = null;
  await coordinator.flushAndWait(() => {
    boundary = gate.enter();
    gate.schedule(async () => {
      calls.push("late");
    });
  });
  assert.deepEqual(calls, ["full"]);
  assert.ok(boundary);
  await gate.release(boundary, "import-committed");
  assert.deepEqual(
    calls,
    ["full"],
    "work accepted at the quiescent boundary must not slip into old native state",
  );
}

async function auditDeferredWorkAcceptedDuringDrain(): Promise<void> {
  const ui = createManualUiScheduler();
  let releaseFull!: () => void;
  const fullPending = new Promise<void>((resolve) => {
    releaseFull = resolve;
  });
  const calls: string[] = [];
  const coordinator = new DeferredReminderWorkCoordinator({
    scheduleAfterUiSettles: ui.schedule,
    isAppActive: () => true,
    async runFullSync() {
      calls.push("full:start");
      await fullPending;
      calls.push("full:end");
    },
    async runRecordSync() {},
    async runLocalizationRefresh() {
      calls.push("localization");
    },
    onError(_operation, error) {
      throw error;
    },
  });

  coordinator.scheduleFullSync();
  const fence = coordinator.flushAndWait();
  await Promise.resolve();
  coordinator.scheduleLocalizationRefresh();
  releaseFull();
  await fence;
  assert.deepEqual(
    calls,
    ["full:start", "full:end", "localization"],
    "work accepted while the fence is draining must be included before import",
  );
}

const reminderServiceSource = readProjectFile(
  "src/application/reminders/reminder-service.ts",
);
const notificationAdapterSource = readProjectFile(
  "src/platform/notifications/reminder-notification-adapter-core.ts",
);
const notificationResponseOwnershipSection = sourceSection(
  notificationAdapterSource,
  "  interface ResponseSubscriber {",
  "  async function getModule(",
);
const notificationResponseSection = sourceSection(
  notificationAdapterSource,
  "  function subscribeToResponses(",
  "  return {\n    pendingReminderLimit:",
);
const expoNotificationAdapterSource = readProjectFile(
  "src/platform/notifications/expo-reminder-notification-adapter.ts",
);
const reminderCompositionSource = readProjectFile(
  "src/composition/reminders.ts",
);
const reminderRepositorySource = readProjectFile(
  "src/data/sqlite/reminder-day-record-repository.ts",
);
const reminderScheduleSource = readProjectFile(
  "src/domain/reminders/reminder-schedule.ts",
);
const rootLayoutSource = readProjectFile("app/_layout.tsx");
const settingsSource = readProjectFile("src/stores/settings-store.ts");
const settingsCompositionSource = readProjectFile(
  "src/composition/settings.ts",
);
const settingsCoordinatorSource = readProjectFile(
  "src/application/settings/settings-mutation-coordinator.ts",
);
const cancellationSection = sourceSection(
  reminderServiceSource,
  "  private async cancelScheduledReminderIds(",
  "  private async cancelAllScheduledHabitReminders(",
);
const schedulingSection = sourceSection(
  reminderServiceSource,
  "  private async reconcileDesiredSchedules(",
  "  private async replaceGloballyLimitedReminderSchedule(",
);
const drainSection = sourceSection(
  reminderServiceSource,
  "  private async drainFullReminderSyncRequests(",
  "  private ensureFullReminderSyncDrain(",
);
const recordSyncSection = sourceSection(
  reminderServiceSource,
  "  private async syncHabitRemindersAfterRecordChangesNow(",
  "  private syncHabitRemindersAfterRecordChanges(",
);
const foregroundRefreshSection = sourceSection(
  reminderServiceSource,
  "  private async refreshReminderNotificationTimezoneNow(",
  "  private async warmupHabitRemindersNow(",
);
const languageSetter = sourceSection(
  settingsSource,
  "async setLanguage(language)",
  "async setAskFailureReason(enabled)",
);
const reminderToggleSetter = sourceSection(
  settingsSource,
  "async setReminderNotificationsEnabled(enabled)",
  "async setShowArchivedHabitsInStatistics(enabled)",
);

assert.match(
  reminderServiceSource,
  /const REMINDER_WORK_UNITS_PER_UI_YIELD = [1-9]\d*;/,
  "full reminder rebuilds must yield after bounded sequential work",
);
assert.match(cancellationSection, /await control\.checkpoint\(\)/);
assert.match(schedulingSection, /await control\.checkpoint\(\)/);
assert.doesNotMatch(
  cancellationSection,
  /Promise\.all/,
  "native notification cancellation must remain sequential",
);
assert.doesNotMatch(
  schedulingSection,
  /Promise\.all/,
  "native notification scheduling must remain sequential",
);
assert.match(
  drainSection,
  /if \(!this\.isFullReminderSyncCurrent\(revision\)\) \{[\s\S]{0,260}continue;/,
  "a superseded rebuild must not publish or settle stale native state",
);
assert.match(
  drainSection,
  /this\.forcedFullSyncRevision > this\.appliedFullSyncRevision/,
  "forced invalidation must survive until a current rebuild is applied",
);
assert.match(
  drainSection,
  /this\.refreshAndroidChannelRevision > this\.appliedFullSyncRevision/,
  "channel localization invalidation must survive superseded rebuilds",
);
assert.match(
  recordSyncSection,
  /this\.settledFullSyncRevision < this\.requestedFullSyncRevision/,
  "a pending full rebuild must supersede redundant per-record repair",
);
assert.match(
  recordSyncSection,
  /this\.reconcileDesiredSchedules\([\s\S]{0,260}changedHabitIdSet/,
  "per-record native scheduling must reconcile only the changed habit set",
);
assert.match(
  recordSyncSection,
  /loadReminderRecordsByHabit\(\s*changedHabits,\s*now,?\s*\)/,
  "one coalesced record batch must load all affected habit records together",
);
assert.equal(
  recordSyncSection.match(/listScheduledHabitReminders\(\)/g)?.length,
  1,
  "one coalesced record batch must inspect native reminders only once",
);
assert.match(
  languageSetter,
  /settingsMutationCoordinator\.submit\(\{[\s\S]{0,100}scope,[\s\S]{0,100}value: normalizedLanguage/,
  "language persistence must submit one typed value for durable and global-i18n reconciliation",
);
assert.doesNotMatch(
  languageSetter,
  /whenEffectsIdle|scheduleReminderNotificationLocalizationRefresh/,
  "the setter must not create reminder work after the settings-effects barrier has already settled",
);
assert.match(
  settingsCompositionSource,
  /function changeI18nLanguageInCurrentTurn[\s\S]{0,700}Promise\.resolve\(change\)\.then\(\s*\(\) => \{[\s\S]{0,500}scheduleReminderNotificationLocalizationRefresh\(\)/,
  "successful apply and rollback must register global reminder work before their settings effect settles",
);
assert.match(
  settingsCompositionSource,
  /registerLoadedSettingsPlatformEffects[\s\S]{0,220}scheduleReminderNotificationLocalizationRefresh\(\);[\s\S]{0,180}reconcileConfirmedSideEffect\([\s\S]{0,80}"reminderNotifications"/,
  "load-time reminder master reconciliation must enter the tracked settings effect owner",
);
assert.match(
  sourceSection(
    reminderServiceSource,
    "  scheduleReminderNotificationLocalizationRefresh(): void {",
    "  refreshReminderNotificationTimezone(): Promise<void> {",
  ),
  /this\.replacementGate\.schedule\(async \(\) => \{\s*this\.deferredWork\.scheduleLocalizationRefresh\(\)/,
  "localization admission must remain inside the existing replacement gate",
);
assert.match(
  reminderServiceSource,
  /startPendingReminderWorkBeforeBackground\(\): void[\s\S]{0,120}this\.deferredWork\.startAcceptedWorkNow\(\)/,
  "the platform facade must expose a synchronous background admission boundary",
);
assert.match(
  rootLayoutSource,
  /if \(state === "active"\)[\s\S]{0,700}else \{[\s\S]{0,100}startPendingReminderWorkBeforeBackground\(\)/,
  "AppState background must start reminder jobs before frame callbacks pause",
);
assert.match(
  rootLayoutSource,
  /if \(state === "active"\)[\s\S]{0,300}retryFailedSettingsPlatformEffects\(\)[\s\S]{0,300}refreshReminderNotificationTimezone\(\)\.catch/,
  "foreground resume must re-admit dormant settings and reminder native repairs",
);
assert.match(
  notificationResponseSection,
  /void getModule\(\)\.catch\(/,
  "notification response registration must have a terminal rejection boundary",
);
const notificationListenerRegistrationIndex =
  notificationResponseOwnershipSection.indexOf(
    "module.addNotificationResponseReceivedListener((response) =>",
  );
const lastNotificationResponseReadIndex =
  notificationResponseOwnershipSection.indexOf(
    "handleResponse(module, module.getLastNotificationResponse())",
  );
assert.ok(
  notificationListenerRegistrationIndex >= 0 &&
    lastNotificationResponseReadIndex > notificationListenerRegistrationIndex,
  "the native listener must be registered before the cold-start response is read",
);
assert.match(
  notificationResponseOwnershipSection,
  /subscriber\.handledResponseIdentifiers\.has\(request\.identifier\)[\s\S]{0,180}subscriber\.handledResponseIdentifiers\.add\(request\.identifier\)/,
  "live and cold-start delivery must retain exact subscription-local dedupe",
);
assert.match(
  notificationResponseOwnershipSection,
  /const responseSubscribers = new Map<number, ResponseSubscriber>\(\);[\s\S]{0,180}let nativeResponseSubscription:/,
  "the adapter must own subscriber fan-out and exactly one native subscription slot",
);
assert.match(
  notificationAdapterSource,
  /if \(moduleCache\) ensureResponseListenerForModule\(moduleCache\);[\s\S]{0,500}ensureResponseListenerForModule\(module\);/,
  "later cached and newly successful module access must repair a transient listener failure",
);
assert.doesNotMatch(
  notificationResponseOwnershipSection,
  /setTimeout|setInterval|queueMicrotask/,
  "listener repair must wait for an explicit adapter operation instead of creating a retry storm",
);
assert.match(
  notificationAdapterSource,
  /const HANDLED_REMINDER_RESPONSE_IDENTIFIER_LIMIT = 64;[\s\S]{0,160}const processHandledResponseIdentifiers = new Set<string>\(\);[\s\S]{0,600}while \([\s\S]{0,120}processHandledResponseIdentifiers\.size >[\s\S]{0,100}HANDLED_REMINDER_RESPONSE_IDENTIFIER_LIMIT/,
  "root remount dedupe must be process-owned and strictly bounded",
);
assert.match(
  notificationResponseOwnershipSection,
  /if \(!response \|\| responseSubscribers\.size === 0\) return;/,
  "queued native responses must not outlive their subscription owner",
);
assert.match(
  notificationResponseSection,
  /responseSubscribers\.delete\(subscriberId\)[\s\S]{0,260}responseSubscribers\.size > 0[\s\S]{0,500}subscription\.remove\(\)/,
  "only the last adapter subscriber may remove the shared native listener",
);
assert.match(
  reminderServiceSource,
  /async flushAndFreezePendingReminderWork[\s\S]{0,420}this\.deferredWork\.flushAndWait\(\(\) => \{[\s\S]{0,160}this\.replacementGate\.enter\(\)/,
  "import must freeze new reminder admission in the final quiescent-check turn",
);
assert.match(
  reminderServiceSource,
  /reconcileReminderNotificationsAfterImport\(\): Promise<void> \{[\s\S]{0,220}await this\.recoverReminderSnapshot\(\)[\s\S]{0,220}force: true/,
  "committed import must rebuild native reminders from the published generation",
);
assert.match(
  foregroundRefreshSection,
  /!this\.nativeReconciliationDirty[\s\S]{0,200}!this\.nativeChannelRefreshDirty[\s\S]{0,1800}force: true/,
  "failed native work must remain dormant until an explicit foreground repair",
);
assert.doesNotMatch(
  reminderServiceSource,
  /from "react-native"|expo-notifications|@\/i18n\/config|runtimeDb|\bSELECT\b|Intl\.DateTimeFormat|new Date\(/,
  "application reminder orchestration must depend only on explicit ports",
);
assert.match(
  reminderServiceSource,
  /const now = this\.dependencies\.clock\.now\(\)[\s\S]{0,800}planHabitReminderDates\([\s\S]{0,180}\bnow\b/,
  "the application service must pass an injected instant to domain scheduling",
);
assert.doesNotMatch(
  reminderScheduleSource,
  /now\s*=/,
  "domain scheduling must not hide an environment clock default",
);
assert.match(
  reminderRepositorySource,
  /SELECT habit_id AS habitId, date, status[\s\S]{0,100}FROM day_records/,
  "the reminder day-record query must be owned by the SQLite adapter",
);
assert.match(
  expoNotificationAdapterSource,
  /import\("expo-notifications\/build\/scheduleNotificationAsync"\)/,
  "local notifications must retain the direct lazy Expo import path",
);
assert.doesNotMatch(
  expoNotificationAdapterSource,
  /await import\("expo-notifications"\)/,
  "runtime code must not load the Expo notification barrel",
);
assert.equal(
  reminderCompositionSource.match(/createReminderService\(/g)?.length,
  1,
  "composition must wire exactly one reminder application singleton",
);
assert.match(
  reminderToggleSetter,
  /settingsMutationCoordinator\.submit\(\{[\s\S]{0,100}scope,[\s\S]{0,100}value: enabled/,
  "the reminder toggle must submit one typed value for durable and native reconciliation",
);
const settingsCommandExecution = sourceSection(
  settingsCoordinatorSource,
  "  private async executeCommand<Scope extends SettingMutationScope>(",
  "  private requestSideEffect(",
);
const settingsPersistenceIndex = settingsCommandExecution.indexOf(
  'if (persistence.kind === "write")',
);
const durableConfirmationIndex = settingsCommandExecution.indexOf(
  "this.confirmCommittedValue(",
);
const nativeEffectRequestIndex = settingsCommandExecution.indexOf(
  'this.requestSideEffect(effect.scope, revision, effect.effect, "apply");',
);
assert.ok(
  settingsPersistenceIndex >= 0 &&
    durableConfirmationIndex > settingsPersistenceIndex &&
    nativeEffectRequestIndex > durableConfirmationIndex,
  "SQLite must confirm the durable baseline before slow native reconciliation is requested",
);
assert.match(
  settingsCoordinatorSource,
  /scope === "reminderNotifications"[\s\S]{0,180}kind: "reminder-master", enabled: value as boolean/,
  "the coordinator must derive reminder reconciliation from the same value it persists",
);
assert.match(
  settingsCoordinatorSource,
  /if \(!this\.isCurrent\(requested\.scope, requested\.revision\)\)\s*continue;/,
  "only the latest durable intent may reach the native side-effect owner",
);
assert.match(
  settingsCoordinatorSource,
  /const confirmedValue = this\.getConfirmedValue\(command\.scope\)[\s\S]{0,400}const effect = sideEffectForValue\(command\.scope, confirmedValue\)[\s\S]{0,320}"rollback"/,
  "a failed latest toggle must publish the confirmed rollback intent",
);
assert.match(
  settingsCompositionSource,
  /setReminderMasterEnabled: \(enabled, phase\)[\s\S]{0,180}requestPermission: enabled && phase === "apply"/,
  "only an explicit successful reminder-enable intent may present notification permission UI; load, repair and rollback remain passive",
);
assert.match(
  settingsCoordinatorSource,
  /reconcileConfirmedSideEffect\([\s\S]{0,420}requestSideEffect\(effect\.scope, revision, effect\.effect, "reconcile"\)/,
  "a loaded reminder value must carry a distinct passive reconciliation phase instead of impersonating a user apply",
);

auditReminderScheduleDates();

let auditDeadline: ReturnType<typeof setTimeout>;
const auditTimeout = new Promise<never>((_, reject) => {
  auditDeadline = setTimeout(() => reject(new Error("Reminder audit did not reach its terminal boundary")), 30000);
});
void Promise.race([
  (async () => {
    await auditDeferredReminderCoordinator();
    await auditBackgroundReminderAdmission();
    await auditDeferredWorkAcceptedDuringDrain();
    await auditReminderReplacementGate();
    await auditQuiescentFreezeHasNoAdmissionGap();
    await auditReminderServiceBehavior();
    await auditReminderSnapshotRecovery();
    await auditDeniedReminderCleanup();
    await auditReminderCivilDateRefill();
    await auditReminderSameDayCapacity();
    await auditReminderAdmissionOwnership();
    await auditNotificationAdapterBehavior();
    await auditReminderSchedulingJournal();
    await auditAlarmRecoveryAfterProcessRestart();
    await auditReminderRecordQueryWindow();
    await auditReminderPermissionStatus();
    await auditAndroidReminderWorkAdmission();
    console.log("Reminder sync audit passed.");
  })(),
  auditTimeout,
]).then(
  () => clearTimeout(auditDeadline),
  (error) => {
    clearTimeout(auditDeadline);
    console.error(error);
    process.exitCode = 1;
  },
);
