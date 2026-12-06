import type { DayRecord, Habit } from "../../src/types/habit";
import type { StatisticsPeriod } from "../../src/types/settings";

export interface StatisticsEquivalenceSource {
  allHabits: Habit[];
  allRecords: DayRecord[];
  showArchivedHabitsInStatistics: boolean;
  todayStr: string;
}

export interface StatisticsEquivalenceFixture {
  name: string;
  source: StatisticsEquivalenceSource;
  targets: readonly {
    period: StatisticsPeriod;
    periodOffset: number;
  }[];
}

const targets = [
  { period: "week", periodOffset: 0 },
  { period: "week", periodOffset: -1 },
  { period: "month", periodOffset: 0 },
  { period: "month", periodOffset: -1 },
  { period: "year", periodOffset: 0 },
  { period: "year", periodOffset: -1 },
] as const;

function habit(id: number, overrides: Partial<Habit>): Habit {
  return {
    id,
    name: `Habit ${id}`,
    description: null,
    descriptionVisible: true,
    repeatSchedule: { type: "daily" },
    scheduleHistory: [
      {
        effectiveFrom: "2026-01-01",
        startDate: "2026-01-01",
        repeatSchedule: { type: "daily" },
      },
    ],
    startDate: "2026-01-01",
    reminderEnabled: false,
    reminderTime: null,
    displayOrder: id - 1,
    isArchived: false,
    archivedAt: null,
    archiveHistory: [],
    createdAt: id,
    updatedAt: id,
    ...overrides,
  };
}

function records(
  habitId: number,
  entries: readonly [date: string, status: DayRecord["status"]][],
): DayRecord[] {
  return entries.map(([date, status], index) => ({
    id: habitId * 100 + index,
    habitId,
    date,
    status,
    createdAt: habitId * 100 + index,
    updatedAt: habitId * 100 + index,
  }));
}

const mixedHabits: Habit[] = [
  habit(1, {
    name: "Daily",
    startDate: "2026-08-24",
    scheduleHistory: [
      {
        effectiveFrom: "2026-08-24",
        startDate: "2026-08-24",
        repeatSchedule: { type: "daily" },
      },
    ],
  }),
  habit(2, {
    name: "Weekdays with pause",
    startDate: "2026-08-01",
    repeatSchedule: { type: "weekdays", days: [1, 3, 5] },
    scheduleHistory: [
      {
        effectiveFrom: "2026-08-01",
        startDate: "2026-08-01",
        repeatSchedule: { type: "weekdays", days: [1, 3, 5] },
      },
    ],
    archiveHistory: [
      {
        archivedAt: 1,
        restoredAt: 2,
        archivedDate: "2026-08-26",
        restoredDate: "2026-08-28",
      },
    ],
  }),
  habit(3, {
    name: "Archived monthly",
    startDate: "2026-01-01",
    repeatSchedule: { type: "monthly", dates: [1, 15, 31] },
    scheduleHistory: [
      {
        effectiveFrom: "2026-01-01",
        startDate: "2026-01-01",
        repeatSchedule: { type: "monthly", dates: [1, 15, 31] },
      },
    ],
    isArchived: true,
    archivedAt: 3,
    archiveHistory: [
      {
        archivedAt: 3,
        restoredAt: null,
        archivedDate: "2026-08-20",
        restoredDate: null,
      },
    ],
  }),
  habit(4, {
    name: "Changed schedule",
    startDate: "2026-06-01",
    repeatSchedule: { type: "weekdays", days: [2, 4, 6] },
    scheduleHistory: [
      {
        effectiveFrom: "2026-06-01",
        startDate: "2026-06-01",
        repeatSchedule: { type: "interval", every: 2 },
      },
      {
        effectiveFrom: "2026-08-20",
        startDate: "2026-06-01",
        repeatSchedule: { type: "weekdays", days: [2, 4, 6] },
      },
    ],
  }),
  habit(5, {
    name: "Future",
    startDate: "2026-09-01",
    scheduleHistory: [
      {
        effectiveFrom: "2026-09-01",
        startDate: "2026-09-01",
        repeatSchedule: { type: "daily" },
      },
    ],
  }),
  habit(6, {
    name: "From completion",
    startDate: "2026-08-01",
    repeatSchedule: { type: "interval", every: 3, fromCompletion: true },
    scheduleHistory: [
      {
        effectiveFrom: "2026-08-01",
        startDate: "2026-08-01",
        repeatSchedule: { type: "interval", every: 3, fromCompletion: true },
      },
    ],
  }),
];

const mixedRecords = [
  ...records(1, [
    ["2026-08-24", "maximum"],
    ["2026-08-25", "failure"],
    ["2026-08-26", "done"],
    ["2026-08-27", "skipped"],
    ["2026-08-28", "minimum"],
    ["2026-08-29", "done"],
  ]),
  ...records(2, [
    ["2026-08-24", "failure"],
    ["2026-08-28", "maximum"],
  ]),
  ...records(3, [
    ["2026-01-01", "done"],
    ["2026-08-01", "minimum"],
    ["2026-08-15", "failure"],
  ]),
  ...records(4, [
    ["2026-08-18", "done"],
    ["2026-08-20", "failure"],
    ["2026-08-22", "maximum"],
    ["2026-08-25", "minimum"],
    ["2026-08-27", "done"],
    ["2026-08-29", "failure"],
  ]),
  ...records(6, [
    ["2026-08-01", "done"],
    ["2026-08-05", "maximum"],
    ["2026-08-10", "minimum"],
    ["2026-08-14", "skipped"],
    ["2026-08-15", "failure"],
  ]),
];

const boundaryHabits: Habit[] = [
  habit(11, {
    name: "DST history",
    startDate: "2024-02-29",
    repeatSchedule: { type: "interval", every: 2 },
    scheduleHistory: [
      {
        effectiveFrom: "2024-02-29",
        startDate: "2024-02-29",
        repeatSchedule: { type: "monthly", dates: [29, 31] },
      },
      {
        effectiveFrom: "2026-03-27",
        startDate: "2024-02-29",
        repeatSchedule: { type: "interval", every: 2 },
      },
    ],
    archiveHistory: [
      {
        archivedAt: 11,
        restoredAt: 12,
        archivedDate: "2026-03-28",
        restoredDate: "2026-03-29",
      },
    ],
  }),
  habit(12, {
    name: "Year boundary",
    startDate: "2025-12-31",
    repeatSchedule: { type: "weekdays", days: [1, 7] },
    scheduleHistory: [
      {
        effectiveFrom: "2025-12-31",
        startDate: "2025-12-31",
        repeatSchedule: { type: "weekdays", days: [1, 7] },
      },
    ],
  }),
];

const boundaryRecords = [
  ...records(11, [
    ["2024-02-29", "done"],
    ["2024-03-31", "maximum"],
    ["2026-03-27", "minimum"],
    ["2026-03-29", "done"],
  ]),
  ...records(12, [
    ["2025-12-31", "done"],
    ["2026-03-23", "failure"],
    ["2026-03-29", "maximum"],
  ]),
];

export const statisticsEquivalenceFixtures: readonly StatisticsEquivalenceFixture[] =
  [
    {
      name: "mixed-including-archived",
      source: {
        allHabits: mixedHabits,
        allRecords: mixedRecords,
        showArchivedHabitsInStatistics: true,
        todayStr: "2026-08-29",
      },
      targets,
    },
    {
      name: "mixed-excluding-archived",
      source: {
        allHabits: mixedHabits,
        allRecords: mixedRecords,
        showArchivedHabitsInStatistics: false,
        todayStr: "2026-08-29",
      },
      targets,
    },
    {
      name: "local-date-boundaries",
      source: {
        allHabits: boundaryHabits,
        allRecords: boundaryRecords,
        showArchivedHabitsInStatistics: true,
        todayStr: "2026-03-29",
      },
      targets,
    },
  ];

export const expectedStatisticsEquivalenceHashes = new Map<string, string>([
  ["mixed-including-archived:week:0", "38eb460d43ed0572f15af716f009cf2b247f7013fb8a8359fc5937a7c9c6c0e0"],
  ["mixed-including-archived:week:-1", "dcb9d1839d3b259b8de324f04a31c06977d9fc1798313d31370e81144736203f"],
  ["mixed-including-archived:month:0", "3e154ff498ed12c1aa5f1c2440cb930fe9373f6e5c424ba6852da9434563295d"],
  ["mixed-including-archived:month:-1", "a96283257583cad3abe1ab6dab7b8ab1a8a38624938dbce472699e847a3da273"],
  ["mixed-including-archived:year:0", "e59750222c72cca0470ed0cc6ecff459a5a0da0cd7460fd5b6ef0d1c390ab11d"],
  ["mixed-including-archived:year:-1", "89726931f0cfb69adcfb17aa26a16232902187268be3ea1b4bb6d434fabf52b3"],
  ["mixed-excluding-archived:week:0", "38eb460d43ed0572f15af716f009cf2b247f7013fb8a8359fc5937a7c9c6c0e0"],
  ["mixed-excluding-archived:week:-1", "dcb9d1839d3b259b8de324f04a31c06977d9fc1798313d31370e81144736203f"],
  ["mixed-excluding-archived:month:0", "14a6a1ad1228c4f2fbf9a1e7948106bf65a62a382947b53bf816fc472656c7b3"],
  ["mixed-excluding-archived:month:-1", "4a62cbcb8d34ac7029f5d46193d8af07eb912702777a38f239064ac3d61cd7e5"],
  ["mixed-excluding-archived:year:0", "7eb189d5117b0ac29bb01a496a4023d7d7b5ce69048457e1d4effca6b0b9300b"],
  ["mixed-excluding-archived:year:-1", "89726931f0cfb69adcfb17aa26a16232902187268be3ea1b4bb6d434fabf52b3"],
  ["local-date-boundaries:week:0", "a609a3758de2b65fd845bc2efaf313ab9773b2aac878434ddde40bcc3771339e"],
  ["local-date-boundaries:week:-1", "06a26dff0b588a9baaf33930f84aaa425a10ea0c73d541efa4e462b22f8ad661"],
  ["local-date-boundaries:month:0", "79552081f5aa8fa54cb3713f4b87a9929f7127e3464036c1ed3a7cfb11a98755"],
  ["local-date-boundaries:month:-1", "562b4adafc38ee57eeddc4b9aae7cf01cbc7e921543cb3b5d55339f9cba7155e"],
  ["local-date-boundaries:year:0", "ca03cd027eacaaf1181bb1aeea0c25048708cbf72d772551afa2dee377fab221"],
  ["local-date-boundaries:year:-1", "81b1f12be08af13eef5bdce1038d0d210f60aa297d2837843c1aa2ab16813fb2"],
]);
