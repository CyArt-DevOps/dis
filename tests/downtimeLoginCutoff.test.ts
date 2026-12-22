import { describe, it, expect, vi, beforeEach } from "vitest";

// An outage before the login cutoff moves the cutoff later by the outage time (spec 2026-12-16).
vi.mock("../src/services/holidays.js", async (orig) => ({ ...(await orig<object>()), holidayMap: vi.fn(async () => new Map()) }));

const DAY = "2026-12-15"; // Tuesday, 14:00 IST normally
const db = {
  member: { findMany: vi.fn() },
  termination: { findMany: vi.fn(async () => []) },
  attendance: { findMany: vi.fn() },
  voiceSession: { findMany: vi.fn(), groupBy: vi.fn() },
  downtimeWindow: { findMany: vi.fn() },
  downtimeCredit: { findMany: vi.fn() },
};
vi.mock("../src/core/db.js", () => ({ prisma: db }));

const { complianceForDay } = await import("../src/services/voiceStats.js");

const WINDOW = { startAt: new Date("2026-12-15T07:22:55Z"), endAt: new Date("2026-12-15T08:39:55Z") }; // 12:52:55-14:09:55 IST
const H = 3600;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T06:00:00Z"));
  db.member.findMany.mockResolvedValue([{ id: "a", fullName: "A", tag: "a", batch: null, project: null, module: null, pod: null }]);
  db.attendance.findMany.mockResolvedValue([{ userId: "a", seconds: 6 * H }]);
  // first join 14:30 IST: late against 14:00, on time against 15:07:05
  db.voiceSession.findMany.mockImplementation(async (args: { where: { leftAt?: null } }) =>
    args.where.leftAt === null ? [] : [{ userId: "a", joinedAt: new Date("2026-12-15T09:00:00Z"), leftAt: new Date("2026-12-15T15:00:00Z") }]
  );
  db.voiceSession.groupBy.mockResolvedValue([]);
  db.downtimeCredit.findMany.mockResolvedValue([]);
});

describe("login cutoff on an outage day", () => {
  it("moves the cutoff later by the outage time before 14:00", async () => {
    db.downtimeWindow.findMany.mockResolvedValue([WINDOW]);
    const r = await complianceForDay("g1", DAY);
    expect(r.rows[0]!.loginOnTime).toBe(true); // cutoff 14:00 + 67m05s = 15:07:05 IST
    expect(r.rows[0]!.status).toBe("compliant");
  });
  it("keeps 14:00 when there was no outage", async () => {
    db.downtimeWindow.findMany.mockResolvedValue([]);
    const r = await complianceForDay("g1", DAY);
    expect(r.rows[0]!.loginOnTime).toBe(false);
    expect(r.rows[0]!.status).toBe("late-login");
  });
});

describe("login cutoff in the calendar", () => {
  it("moves the cutoff on outage days, on normal and half-day rows", async () => {
    vi.resetModules();
    vi.doMock("../src/config/loader.js", () => ({
      org: { timezone: "Asia/Kolkata", attendancePolicy: { windowStart: "11:30", loginBy: "14:00", windowEnd: "17:30", minHours: 5.5, workdays: [1, 2, 3, 4, 5], trackingStartsOn: "2026-06-01" } },
      activeProjects: () => [],
    }));
    const ist = (hhmm: string) => new Date(`${DAY}T${hhmm}:00+05:30`);
    db.member.findMany.mockResolvedValue(["a", "b"].map((id) => ({ id, fullName: id, displayName: id, tag: id, batch: null, project: null, module: null, pod: null, joinedAt: new Date("2026-10-01T00:00:00Z") })));
    db.attendance.findMany.mockResolvedValue([]);
    (db.attendance as Record<string, unknown>).groupBy = vi.fn(async () => []);
    (db as Record<string, unknown>).leaveRequest = {
      findMany: vi.fn(async () => [{ userId: "b", startAt: ist("11:30"), endAt: ist("14:30"), approvedDays: DAY, halfDay: true, halfStart: "11:30", halfEnd: "14:30" }]),
    };
    db.voiceSession.findMany.mockResolvedValue([
      { userId: "a", joinedAt: ist("14:30"), leftAt: ist("20:00"), creditedUpTo: null },
      { userId: "b", joinedAt: ist("15:30"), leftAt: ist("20:00"), creditedUpTo: null }, // half-day cutoff 14:30 + 67m05s = 15:37:05
    ]);
    db.downtimeWindow.findMany.mockResolvedValue([WINDOW]);
    const { buildCalendars } = await import("../src/services/calendar.js");
    const cals = await buildCalendars("g1", {}, DAY, DAY);
    const day = (id: string) => cals.find((c) => c.userId === id)!.days[0]!;
    expect(day("a").onTime).toBe(true);
    expect(day("b")).toMatchObject({ halfDay: { start: "11:30", end: "14:30" }, onTime: true });
    db.downtimeWindow.findMany.mockResolvedValue([]);
    const again = await buildCalendars("g1", {}, DAY, DAY);
    expect(again.find((c) => c.userId === "a")!.days[0]!.onTime).toBe(false);
    expect(again.find((c) => c.userId === "b")!.days[0]!.onTime).toBe(false);
  });
});

describe("a member who never joined but got downtime credit", () => {
  it("is not absent in the compliance report (judged on seconds)", async () => {
    db.downtimeWindow.findMany.mockResolvedValue([WINDOW]);
    db.voiceSession.findMany.mockImplementation(async () => []);
    db.attendance.findMany.mockResolvedValue([{ userId: "a", seconds: 77 * 60 }]);
    db.downtimeCredit.findMany.mockResolvedValue([{ userId: "a", day: DAY }]);
    const r = await complianceForDay("g1", DAY);
    expect(r.rows[0]!.status).toBe("short-hours");
    db.downtimeCredit.findMany.mockResolvedValue([]);
    expect((await complianceForDay("g1", DAY)).rows[0]!.status).toBe("absent");
    db.attendance.findMany.mockResolvedValue([{ userId: "a", seconds: 6 * 3600 }]);
    db.downtimeCredit.findMany.mockResolvedValue([{ userId: "a", day: DAY }]);
    expect((await complianceForDay("g1", DAY)).rows[0]!.status).toBe("compliant");
  });
  it("is partial, not missing, in the calendar", async () => {
    vi.resetModules();
    vi.doMock("../src/config/loader.js", () => ({
      org: { timezone: "Asia/Kolkata", attendancePolicy: { windowStart: "11:30", loginBy: "14:00", windowEnd: "17:30", minHours: 5.5, workdays: [1, 2, 3, 4, 5], trackingStartsOn: "2026-06-01" } },
      activeProjects: () => [],
    }));
    db.member.findMany.mockResolvedValue(["a", "b"].map((id) => ({ id, fullName: id, displayName: id, tag: id, batch: null, project: null, module: null, pod: null, joinedAt: new Date("2026-10-01T00:00:00Z") })));
    db.attendance.findMany.mockResolvedValue([{ userId: "a", day: DAY, seconds: 4000 }]);
    (db.attendance as Record<string, unknown>).groupBy = vi.fn(async () => []);
    (db as Record<string, unknown>).leaveRequest = { findMany: vi.fn(async () => []) };
    db.voiceSession.findMany.mockResolvedValue([]);
    db.downtimeWindow.findMany.mockResolvedValue([WINDOW]);
    db.downtimeCredit.findMany.mockResolvedValue([{ userId: "a", day: DAY }]);
    const { buildCalendars } = await import("../src/services/calendar.js");
    const cals = await buildCalendars("g1", {}, DAY, DAY);
    expect(cals.find((c) => c.userId === "a")!.days[0]!.status).toBe("partial");
    expect(cals.find((c) => c.userId === "b")!.days[0]!.status).toBe("missing");
  });
  it("does not break when the credit table cannot be read", async () => {
    db.downtimeCredit.findMany.mockRejectedValue(new Error("no table"));
    db.downtimeWindow.findMany.mockResolvedValue([]);
    db.voiceSession.findMany.mockImplementation(async () => []);
    db.attendance.findMany.mockResolvedValue([]);
    expect((await complianceForDay("g1", DAY)).rows[0]!.status).toBe("absent");
  });
});
