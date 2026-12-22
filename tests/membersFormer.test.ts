import { describe, it, expect, vi, beforeEach } from "vitest";

// Members page: people who left stay listed with a tag, and are never judged against the day's rules.
vi.mock("../src/services/holidays.js", async (orig) => ({ ...(await orig<object>()), holidayMap: vi.fn(async () => new Map()) }));

const DAY = "2026-12-15"; // Tuesday
const db = {
  member: { findMany: vi.fn() },
  termination: { findMany: vi.fn() },
  attendance: { findMany: vi.fn(async () => []) },
  voiceSession: { findMany: vi.fn(), groupBy: vi.fn(async () => []) },
  downtimeWindow: { findMany: vi.fn(async () => []) },
  downtimeCredit: { findMany: vi.fn(async () => []) },
};
vi.mock("../src/core/db.js", () => ({ prisma: db }));
const { complianceForDay } = await import("../src/services/voiceStats.js");

const member = (id: string, extra: object = {}) => ({
  id, fullName: id, tag: id, batch: null, project: null, module: null, pod: null, status: "active", formerAt: null, formerReason: null, ...extra,
});
const LEFT = new Date("2026-12-09T09:49:00Z");
const row = async (id: string) => (await complianceForDay("g1", DAY)).rows.find((r) => r.userId === id);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T06:00:00Z"));
  db.termination.findMany.mockResolvedValue([]);
  db.voiceSession.findMany.mockResolvedValue([]);
});

describe("former and terminated interns in the daily member list", () => {
  it("lists a former intern with the reason instead of leaving them out", async () => {
    db.member.findMany.mockImplementation(async (a: { where: { status?: unknown } }) =>
      a.where.status ? [] : [member("gone", { status: "former", formerAt: LEFT, formerReason: "Project CTEM dissolved" })]
    );
    expect(await row("gone")).toMatchObject({ status: "former", ended: { kind: "former", at: LEFT, reason: "Project CTEM dissolved" } });
  });
  it("marks a removed, terminated intern terminated, not absent", async () => {
    db.member.findMany.mockResolvedValue([member("t"), member("left"), member("a")]);
    db.termination.findMany.mockResolvedValue([
      { userId: "t", reason: "3 warnings", createdAt: LEFT, kicked: true, error: null },
      { userId: "left", reason: "3 warnings", createdAt: LEFT, kicked: false, error: "Member is no longer in the server." },
    ]);
    expect(await row("t")).toMatchObject({ status: "terminated", ended: { kind: "terminated", reason: "3 warnings" } });
    expect((await row("left"))!.status).toBe("terminated");
    expect(await row("a")).toMatchObject({ status: "absent", ended: null });
  });
  it("keeps judging someone the bot could not remove, or who came back", async () => {
    db.member.findMany.mockResolvedValue([member("stuck"), member("back")]);
    db.termination.findMany.mockResolvedValue([
      { userId: "stuck", reason: "r", createdAt: LEFT, kicked: false, error: "Bot lacks permission or role position to remove this member." },
      { userId: "back", reason: "r", createdAt: LEFT, kicked: true, error: null },
    ]);
    db.voiceSession.findMany.mockImplementation(async (a: { where: { userId?: unknown } }) =>
      a.where.userId ? [{ userId: "back", joinedAt: new Date("2026-12-11T06:00:00Z") }] : []
    );
    expect(await row("stuck")).toMatchObject({ status: "absent", ended: null });
    expect(await row("back")).toMatchObject({ status: "absent", ended: null });
  });
});
