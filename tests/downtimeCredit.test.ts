import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/core/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("../src/services/holidays.js", async (orig) => ({ ...(await orig<object>()), holidayMap: vi.fn(async () => new Map()) }));

const db = {
  member: { findMany: vi.fn() },
  voiceSession: { findMany: vi.fn() },
  leaveRequest: { findMany: vi.fn() },
  downtimeWindow: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
  downtimeCredit: { deleteMany: vi.fn(), createMany: vi.fn(), findMany: vi.fn(), groupBy: vi.fn() },
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
};
vi.mock("../src/core/db.js", () => ({ prisma: db }));

const { computeCredits, applyWindow, recordWindow, loginExtensions, validateWindowInput, windowDetail, deleteWindow, DowntimeInputError } =
  await import("../src/services/downtime/credit.js");

const W = { start: new Date("2026-12-15T07:22:55Z").getTime(), end: new Date("2026-12-15T08:39:55Z").getTime() }; // 77 min, Tue

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T06:00:00Z"));
  for (const group of Object.values(db)) {
    if (typeof group === "function") (group as ReturnType<typeof vi.fn>).mockReset();
    else for (const fn of Object.values(group)) (fn as ReturnType<typeof vi.fn>).mockReset();
  }
  db.member.findMany.mockResolvedValue([{ id: "a" }, { id: "b" }, { id: "c" }]);
  db.voiceSession.findMany.mockResolvedValue([
    // b was in voice for the first 30 min of the outage
    { userId: "b", joinedAt: new Date("2026-12-15T06:00:00Z"), leftAt: new Date("2026-12-15T07:52:55Z"), creditedUpTo: null },
  ]);
  db.leaveRequest.findMany.mockResolvedValue([
    { userId: "c", startAt: new Date("2026-12-15T00:00:00Z"), endAt: new Date("2026-12-15T12:00:00Z"), approvedDays: null, halfDay: false, halfStart: null, halfEnd: null },
  ]);
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
  db.$executeRaw.mockResolvedValue(0);
  db.downtimeCredit.deleteMany.mockResolvedValue({ count: 0 });
  db.downtimeCredit.createMany.mockResolvedValue({ count: 0 });
});

describe("computeCredits", () => {
  it("credits everyone not former, tops up over voice, skips leave", async () => {
    const rows = await computeCredits("g1", W);
    expect(rows).toEqual([
      { userId: "a", day: "2026-12-15", seconds: 77 * 60 },
      { userId: "b", day: "2026-12-15", seconds: 47 * 60 },
    ]);
    expect(db.member.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { guildId: "g1", status: { not: "former" } } }));
  });
});

describe("applyWindow", () => {
  it("serializes concurrent calls for the same window and survives a failure", async () => {
    db.downtimeWindow.findUnique.mockResolvedValue({ id: 7, guildId: "g1", startAt: new Date(W.start), endAt: new Date(W.end), deleted: false });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let txCalls = 0;
    db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => {
      txCalls++;
      if (txCalls === 1) { await fn(db); await gate; return; }
      return fn(db);
    });
    const a = applyWindow(7);
    const b = applyWindow(7);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(db.downtimeCredit.deleteMany).toHaveBeenCalledTimes(1); // second has not started
    expect(db.downtimeWindow.findUnique).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([a, b]);
    expect(db.downtimeCredit.deleteMany).toHaveBeenCalledTimes(2);

    // an error in one call does not poison the next
    db.$transaction.mockReset();
    db.$transaction.mockRejectedValueOnce(new Error("boom")).mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
    const c = applyWindow(7);
    const d = applyWindow(7);
    await expect(c).rejects.toThrow("boom");
    await expect(d).resolves.toEqual({ interns: 2, seconds: 77 * 60 + 47 * 60 });
  });

  it("removes old ledger, writes the new one, adds it to Attendance — set-based", async () => {
    db.downtimeWindow.findUnique.mockResolvedValue({ id: 7, guildId: "g1", startAt: new Date(W.start), endAt: new Date(W.end), deleted: false });
    const out = await applyWindow(7);
    expect(out).toEqual({ interns: 2, seconds: 77 * 60 + 47 * 60 });
    expect(db.downtimeCredit.deleteMany).toHaveBeenCalledWith({ where: { windowId: 7 } });
    expect(db.downtimeCredit.createMany).toHaveBeenCalledWith({
      data: [
        { windowId: 7, guildId: "g1", userId: "a", day: "2026-12-15", seconds: 77 * 60 },
        { windowId: 7, guildId: "g1", userId: "b", day: "2026-12-15", seconds: 47 * 60 },
      ],
    });
    expect(db.$executeRaw).toHaveBeenCalledTimes(2); // subtract old, add new
  });
  it("only removes credit for a deleted or still-open window", async () => {
    db.downtimeWindow.findUnique.mockResolvedValue({ id: 8, guildId: "g1", startAt: new Date(W.start), endAt: null, deleted: false });
    expect(await applyWindow(8)).toEqual({ interns: 0, seconds: 0 });
    expect(db.downtimeCredit.createMany).not.toHaveBeenCalled();
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
  });
});

describe("recordWindow", () => {
  it("extends an overlapping auto window instead of adding a second one", async () => {
    db.downtimeWindow.findMany.mockResolvedValue([{ id: 3, startAt: new Date(W.start - 60_000), endAt: new Date(W.start + 60_000), source: "auto-gateway" }]);
    db.downtimeWindow.update.mockResolvedValue({ id: 3 });
    db.downtimeWindow.findUnique.mockResolvedValue({ id: 3, guildId: "g1", startAt: new Date(W.start - 60_000), endAt: new Date(W.end), deleted: false });
    await recordWindow("g1", W, "auto-boot");
    expect(db.downtimeWindow.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 3 },
      data: expect.objectContaining({ startAt: new Date(W.start - 60_000), endAt: new Date(W.end) }),
    }));
    expect(db.downtimeWindow.create).not.toHaveBeenCalled();
  });
  it("creates a new window when nothing overlaps", async () => {
    db.downtimeWindow.findMany.mockResolvedValue([]);
    db.downtimeWindow.create.mockResolvedValue({ id: 9 });
    db.downtimeWindow.findUnique.mockResolvedValue({ id: 9, guildId: "g1", startAt: new Date(W.start), endAt: new Date(W.end), deleted: false });
    await recordWindow("g1", W, "auto-boot");
    expect(db.downtimeWindow.create).toHaveBeenCalledWith({ data: expect.objectContaining({ guildId: "g1", source: "auto-boot", createdBy: "system" }) });
  });
});

describe("loginExtensions", () => {
  it("sums the outage minutes before 14:00 per day", async () => {
    db.downtimeWindow.findMany.mockResolvedValue([{ startAt: new Date(W.start), endAt: new Date(W.end) }]);
    const m = await loginExtensions("g1", ["2026-12-15", "2026-12-16"]);
    expect(m.get("2026-12-15")).toBe(67 * 60 + 5);
    expect(m.get("2026-12-16")).toBeUndefined();
  });
});

describe("validateWindowInput", () => {
  it("rejects end before start, > 7 days, or older than 30 days", () => {
    expect(() => validateWindowInput("2026-12-15T10:00:00Z", "2026-12-15T09:00:00Z")).toThrow(DowntimeInputError);
    expect(() => validateWindowInput("2026-12-01T10:00:00Z", "2026-12-09T10:00:00Z")).toThrow(DowntimeInputError);
    expect(() => validateWindowInput("2026-11-01T10:00:00Z", "2026-11-01T11:00:00Z")).toThrow(DowntimeInputError);
    expect(validateWindowInput("2026-12-15T07:22:55Z", "2026-12-15T08:39:55Z")).toEqual(W);
  });
});

describe("window id validation", () => {
  it.each([NaN, 0, -3, 1.5])("windowDetail and deleteWindow reject id %s with DowntimeInputError", async (id) => {
    await expect(windowDetail("g1", id)).rejects.toBeInstanceOf(DowntimeInputError);
    await expect(deleteWindow("g1", id, "hr")).rejects.toBeInstanceOf(DowntimeInputError);
    expect(db.downtimeWindow.findUnique).not.toHaveBeenCalled();
    expect(db.downtimeCredit.findMany).not.toHaveBeenCalled();
  });
});
