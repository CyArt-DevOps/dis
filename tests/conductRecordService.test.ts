import { describe, it, expect, vi } from "vitest";

/**
 * buildConductRecord for an intern whose internship ended: the record stops on the
 * day it ended, quotes the stored ground and cites the warnings. Database mocked.
 */

vi.mock("../src/config/env.js", () => ({ env: { DISCORD_CLIENT_ID: "999" } }));
vi.mock("../src/core/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../src/config/loader.js", () => ({
  org: {
    attendancePolicy: { windowStart: "11:30", loginBy: "14:00", windowEnd: "17:30", minHours: 5.5, workdays: [1, 2, 3, 4, 5], trackingStartsOn: "2026-12-01" },
    enforcement: { mode: "review", consecutiveShortDays: 2, ackHours: 24, strikeLimit: 3, startsOn: "2026-12-16" },
    projects: [{ key: "op", name: "Op Sour" }],
    timezone: "Asia/Kolkata",
  },
}));

const calendarDays = (from: string, to: string) => {
  const out = [];
  for (let d = new Date(from + "T00:00:00Z"); d <= new Date(to + "T00:00:00Z"); d = new Date(d.getTime() + 86400_000)) {
    const day = d.toISOString().slice(0, 10);
    const wd = d.getUTCDay();
    out.push({ day, status: wd === 0 || wd === 6 ? "off" : "missing", seconds: 0, firstJoinAt: null, onTime: false });
  }
  return out;
};
const buildCalendars = vi.fn(async (_g: string, _s: unknown, from: string, to: string) => [
  { userId: "1", fullName: "Test Intern", batch: "B", project: "Op Sour", module: 1, pod: 1, days: calendarDays(from, to), totals: {}, trackedFrom: "2026-12-01" },
]);
vi.mock("../src/services/calendar.js", () => ({
  buildCalendars,
  dayTargets: () => ({ requiredSeconds: 5.5 * 3600, loginBy: "14:00" }),
}));
vi.mock("../src/services/warnings.js", () => ({
  settledThrough: () => "2026-12-20",
  memberWarnings: async () => ({
    strikes: 2,
    strikeLimit: 3,
    botConnected: false,
    warnings: [
      { id: 15, source: "auto", kind: "hours", status: "sent", reason: "Short hours", days: ["2026-12-09"], issuedBy: "Attendance system", reviewedBy: null, createdAt: new Date("2026-12-10T06:00:00Z"), sentAt: new Date("2026-12-10T06:00:00Z"), ackDueAt: new Date("2026-12-11T06:00:00Z"), acknowledgedAt: null, overdue: true, strikeNumber: 2, notes: [] },
      { id: 12, source: "auto", kind: "hours", status: "acknowledged", reason: "Short hours", days: ["2026-12-03"], issuedBy: "Attendance system", reviewedBy: null, createdAt: new Date("2026-12-04T06:00:00Z"), sentAt: new Date("2026-12-04T06:00:00Z"), ackDueAt: new Date("2026-12-05T06:00:00Z"), acknowledgedAt: new Date("2026-12-04T08:00:00Z"), overdue: false, strikeNumber: 1, notes: [] },
    ],
  }),
}));
vi.mock("../src/services/holidays.js", () => ({ holidayMap: async () => new Map() }));
vi.mock("../src/services/autoWarn.js", () => ({ getAutoWarn: async () => ({ disabledProjects: [] }), autoWarnOff: () => false }));

const prisma = {
  member: {
    findUnique: async () => ({
      id: "1", guildId: "g", fullName: "Test Intern", displayName: null, tag: "t", batch: "B", project: "Op Sour", module: 1, pod: 1,
      registrationDate: null, joinedAt: new Date("2026-12-01T05:00:00Z"), status: "former", formerAt: new Date("2026-12-11T07:00:00Z"), formerReason: "Terminated",
    }),
  },
  termination: {
    findMany: async () => [
      { id: 4, guildId: "g", userId: "1", fullName: "Test Intern", reason: "Internship terminated: 3 formal warnings for non-compliance and violation of regulations.", warnIds: "12,15,16", by: "Attendance system (strict mode)", kicked: true, error: null, createdAt: new Date("2026-12-11T06:30:00Z") },
    ],
  },
  voiceSession: { findMany: async () => [] },
  downtimeCredit: { findMany: async () => [] },
  leaveRequest: { findMany: async () => [] },
  meetingAttendance: {
    findMany: async () => [
      { id: 1, meetingId: 40, status: "absent", actualJoinAt: null, minutesLate: 0, secondsAttended: 0, leaveStatus: null, meeting: { title: "Pod sync", startAt: new Date("2026-12-09T06:30:00Z"), durationMin: 30, mandatory: true, source: "dis" } },
    ],
  },
  warn: { findMany: async () => [{ id: 15, externalUid: "u15", dmChannelId: null, dmMessageId: null }, { id: 12, externalUid: "u12", dmChannelId: "c", dmMessageId: "m" }] },
};
vi.mock("../src/core/db.js", () => ({ prisma }));

const { buildConductRecord, deadlineRow } = await import("../src/services/conductRecord.js");

describe("buildConductRecord for an ended internship", () => {
  it("stops the record on the day it ended and states the termination from its record", async () => {
    const r = await buildConductRecord(
      "g",
      "1",
      { from: "2026-12-01", to: "2026-12-21", label: "Full internship" },
      "HR Tester",
      { now: new Date("2026-12-21T06:00:00Z"), ems: async () => ({ available: false, reason: "EMS does not provide this record to DIS (endpoint not available)." }) }
    );
    expect(r.period.to).toBe("2026-12-11");
    expect(r.period.endedNote).toMatch(/day the internship ended/);
    expect(r.days[r.days.length - 1]!.day).toBe("2026-12-11");
    expect(r.summary.totals.absent).toBe(9); // 1–11 Dec working days, nothing after
    expect(r.summary.status).toBe("Internship ended");
    expect(r.summary.outcome).toContain("(Termination #4)");
    expect(r.summary.outcome).toContain("Warn #12, Warn #15, Warn #16");
    expect(r.terminations[0]!.removal).toBe("Removed from the Discord server.");
    expect(r.warnings.rows.map((w) => w.id)).toEqual([12, 15]);
    expect(r.deadlines.available).toBe(false);
    expect(r.meetings.totals).toMatchObject({ total: 1, absent: 1 });
    expect(r.summary.facts.some((f) => f.startsWith("Meetings in the period: 1; present 0, late 0, left early 0, absent 1"))).toBe(true);
    expect(r.intern.emsId).toBeNull();
    expect(r.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(r.reportId).toBe("CR-1-20261201-20261211-202612211130");
  });
});

describe("task deadlines from EMS", () => {
  const now = new Date("2026-12-21T06:00:00Z");
  const t = (o: Record<string, unknown>) => ({ id: "1", title: "Task", dueAt: "2026-12-10T12:30:00Z", status: "in_progress", ...o }) as never;
  it("a lead's 'not completed' is a missed deadline, with its note", () => {
    const r = deadlineRow(t({ outcome: "not_completed", outcomeAt: "2026-12-10T13:00:00Z", outcomeNote: "No work shown" }), now);
    expect(r.missed).toBe(true);
    expect(r.status).toBe("Recorded as not completed at the deadline (10 Dec 2026, 18:30 IST): No work shown");
  });
  it("work received at the deadline is met even without a submission time", () => {
    const r = deadlineRow(t({ status: "completed", outcome: "received", outcomeAt: "2026-12-10T13:00:00Z" }), now);
    expect(r.missed).toBe(false);
    expect(r.submitted).toBe("Completed; no submission time recorded");
  });
  it("an extension moves the deadline the submission is judged against", () => {
    const r = deadlineRow(t({ extendedTo: "2026-12-15T12:30:00Z", extensionReason: "Exam week", submittedAt: "2026-12-14T10:00:00Z" }), now);
    expect(r.missed).toBe(false);
    expect(r.extension).toBe("Extended to 15 Dec 2026, 18:00 IST: Exam week");
    expect(deadlineRow(t({ submittedAt: "2026-12-11T10:00:00Z" }), now).submitted).toMatch(/after the deadline/);
  });
  it("a past deadline with nothing done is missed; a future one is not yet due", () => {
    expect(deadlineRow(t({}), now).missed).toBe(true);
    const future = deadlineRow(t({ dueAt: "2026-12-30T12:30:00Z" }), now);
    expect(future.missed).toBe(false);
    expect(future.submitted).toBe("Not yet due");
  });
});
