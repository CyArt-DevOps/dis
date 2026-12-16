import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/core/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("../src/services/holidays.js", async (orig) => ({ ...(await orig<object>()), holidayMap: vi.fn(async () => new Map()) }));

const db = {
  member: { findMany: vi.fn() },
  voiceSession: { findMany: vi.fn() },
  leaveRequest: { findMany: vi.fn() },
  downtimeWindow: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
  downtimeCredit: { deleteMany: vi.fn(), createMany: vi.fn(), findMany: vi.fn(), groupBy: vi.fn() },
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
};
vi.mock("../src/core/db.js", () => ({ prisma: db }));

const { computeCredits, applyWindow, recordWindow, loginExtensions, validateWindowInput, windowDetail, deleteWindow, saveWindow, reapplyRecent, listWindows, findOverlappingWindow, DowntimeInputError } =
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
  db.downtimeWindow.findMany.mockResolvedValue([]);
  db.downtimeWindow.findFirst.mockResolvedValue(null);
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
    expect(db.member.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ guildId: "g1", status: { not: "former" } }) }));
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

describe("computeCredits details", () => {
  it("only credits members who had joined before the window ended", async () => {
    await computeCredits("g1", W);
    expect(db.member.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { guildId: "g1", status: { not: "former" }, joinedAt: { lt: new Date(W.end) } },
    }));
  });
  it("counts an open session up to now (the sweep will credit it)", async () => {
    db.voiceSession.findMany.mockResolvedValue([
      { userId: "b", joinedAt: new Date("2026-12-15T06:00:00Z"), leftAt: null, creditedUpTo: new Date("2026-12-15T07:30:00Z") },
    ]);
    vi.setSystemTime(new Date("2026-12-15T09:00:00Z"));
    const rows = await computeCredits("g1", W);
    expect(rows).toEqual([{ userId: "a", day: "2026-12-15", seconds: 77 * 60 }]); // b is covered by the open session
  });
  it("credits minutes once when another live window with a lower id overlaps", async () => {
    // window 4 covers the first 30 minutes of W
    db.downtimeWindow.findMany.mockResolvedValue([{ startAt: new Date(W.start - 600_000), endAt: new Date(W.start + 30 * 60_000) }]);
    const rows = await computeCredits("g1", W, 5);
    expect(db.downtimeWindow.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ guildId: "g1", deleted: false, id: { lt: 5 } }),
    }));
    expect(rows.find((r) => r.userId === "a")!.seconds).toBe(47 * 60);
  });
});

describe("overlap protection", () => {
  const span = { start: W.start, end: W.end };
  it("findOverlappingWindow looks at live windows of any source", async () => {
    db.downtimeWindow.findFirst.mockResolvedValue({ id: 2 });
    expect(await findOverlappingWindow("g1", span, 9)).toEqual({ id: 2 });
    expect(db.downtimeWindow.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ guildId: "g1", deleted: false, id: { not: 9 }, startAt: { lt: new Date(W.end) }, endAt: { gt: new Date(W.start) } }),
    }));
  });
  it("saveWindow rejects a span that overlaps another live window", async () => {
    db.downtimeWindow.findFirst.mockResolvedValue({ id: 2, startAt: new Date(W.start - 3600_000), endAt: new Date(W.start + 60_000) });
    await expect(saveWindow("g1", { start: new Date(W.start).toISOString(), end: new Date(W.end).toISOString() }, "hr")).rejects.toThrow(/^Overlaps the window from .*; edit that one instead\.$/);
    expect(db.downtimeWindow.create).not.toHaveBeenCalled();
  });
  it("edit keeps the note when none is sent, and turns an auto window into manual", async () => {
    db.downtimeWindow.findUnique.mockResolvedValue({ id: 3, guildId: "g1", deleted: false, source: "auto-boot", note: "keep me", startAt: new Date(W.start), endAt: new Date(W.end) });
    db.downtimeWindow.update.mockResolvedValue({});
    await saveWindow("g1", { id: 3, start: new Date(W.start).toISOString(), end: new Date(W.end).toISOString() }, "hr");
    const data = db.downtimeWindow.update.mock.calls[0]![0].data;
    expect(data).not.toHaveProperty("note");
    expect(data.source).toBe("manual");
    db.downtimeWindow.update.mockClear();
    await saveWindow("g1", { id: 3, start: new Date(W.start).toISOString(), end: new Date(W.end).toISOString(), note: "new" }, "hr");
    expect(db.downtimeWindow.update.mock.calls[0]![0].data.note).toBe("new");
  });
  it("an edit re-applies higher-id live windows overlapping its old and new span", async () => {
    db.downtimeWindow.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) =>
      ({ id: where.id, guildId: "g1", deleted: false, source: "manual", note: null, startAt: new Date(W.start), endAt: new Date(W.end) }));
    db.downtimeWindow.update.mockResolvedValue({});
    db.downtimeWindow.findMany.mockImplementation(async (a: { where: { id?: unknown } }) => (a.where.id && (a.where.id as { gt?: number }).gt === 3 ? [{ id: 8 }] : []));
    await saveWindow("g1", { id: 3, start: new Date(W.start).toISOString(), end: new Date(W.end).toISOString() }, "hr");
    const finds = db.downtimeWindow.findUnique.mock.calls.map((c) => c[0].where.id);
    expect(finds).toContain(8);
  });
  it("recordWindow merges with a live window of any source and keeps its source", async () => {
    db.downtimeWindow.findMany.mockResolvedValue([{ id: 3, startAt: new Date(W.start - 600_000), endAt: new Date(W.start + 60_000), source: "manual" }]);
    db.downtimeWindow.update.mockResolvedValue({ id: 3 });
    db.downtimeWindow.findUnique.mockResolvedValue({ id: 3, guildId: "g1", startAt: new Date(W.start - 600_000), endAt: new Date(W.end), deleted: false });
    await recordWindow("g1", W, "auto-gateway");
    const where = db.downtimeWindow.findMany.mock.calls[0]![0].where;
    expect(where).not.toHaveProperty("source");
    expect(db.downtimeWindow.update.mock.calls[0]![0].data).not.toHaveProperty("source");
    expect(db.downtimeWindow.create).not.toHaveBeenCalled();
  });
  it("merging removes the extra window's credit and marks it deleted in one transaction", async () => {
    db.downtimeWindow.findMany.mockResolvedValue([
      { id: 3, startAt: new Date(W.start - 600_000), endAt: new Date(W.start + 60_000), source: "auto-boot" },
      { id: 4, startAt: new Date(W.start + 120_000), endAt: new Date(W.start + 600_000), source: "auto-gateway" },
    ]);
    db.downtimeWindow.update.mockResolvedValue({});
    db.downtimeWindow.findUnique.mockResolvedValue({ id: 3, guildId: "g1", startAt: new Date(W.start - 600_000), endAt: new Date(W.end), deleted: false });
    const order: string[] = [];
    db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => { order.push("tx-start"); const r = await fn(db); order.push("tx-end"); return r; });
    db.downtimeWindow.update.mockImplementation(async (a: { where: { id: number }; data: { deleted?: boolean } }) => { if (a.data.deleted) order.push(`deleted-${a.where.id}`); return {}; });
    db.downtimeCredit.deleteMany.mockImplementation(async (a: { where: { windowId: number } }) => { order.push(`ledger-${a.where.windowId}`); return { count: 0 }; });
    await recordWindow("g1", W, "auto-boot");
    const i = order.indexOf("deleted-4");
    expect(order.slice(i - 1, i + 3)).toEqual(["tx-start", "deleted-4", "ledger-4", "tx-end"]);
  });
});

describe("deleteWindow", () => {
  it("marks deleted and subtracts the ledger in one transaction", async () => {
    db.downtimeWindow.findUnique.mockResolvedValue({ id: 6, guildId: "g1", deleted: false, startAt: new Date(W.start), endAt: new Date(W.end) });
    db.downtimeWindow.update.mockResolvedValue({});
    const order: string[] = [];
    db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => { order.push("tx-start"); const r = await fn(db); order.push("tx-end"); return r; });
    db.downtimeWindow.update.mockImplementation(async () => { order.push("deleted"); return {}; });
    db.downtimeCredit.deleteMany.mockImplementation(async () => { order.push("ledger"); return { count: 0 }; });
    await deleteWindow("g1", 6, "hr");
    expect(order).toEqual(["tx-start", "deleted", "ledger", "tx-end"]);
  });
  it("refuses a window older than 30 days", async () => {
    db.downtimeWindow.findUnique.mockResolvedValue({ id: 6, guildId: "g1", deleted: false, startAt: new Date("2026-10-01T05:00:00Z"), endAt: new Date("2026-10-01T06:00:00Z") });
    await expect(deleteWindow("g1", 6, "hr")).rejects.toBeInstanceOf(DowntimeInputError);
    expect(db.downtimeWindow.update).not.toHaveBeenCalled();
  });
});

describe("reapplyRecent", () => {
  it("also picks deleted windows that still have credit rows", async () => {
    await reapplyRecent("g1", 2);
    expect(db.downtimeWindow.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ OR: [{ deleted: false }, { deleted: true, credits: { some: {} } }] }),
    }));
  });
});

describe("listWindows", () => {
  it("counts distinct interns, not intern-days", async () => {
    db.downtimeWindow.findMany.mockResolvedValue([{ id: 1, startAt: new Date(W.start), endAt: new Date(W.end), source: "manual", note: null, updatedBy: "hr", updatedAt: new Date() }]);
    db.downtimeCredit.groupBy.mockResolvedValue([
      { windowId: 1, userId: "a", _sum: { seconds: 100 } }, { windowId: 1, userId: "a", _sum: { seconds: 50 } }, { windowId: 1, userId: "b", _sum: { seconds: 10 } },
    ]);
    const [r] = await listWindows("g1");
    expect(r!.interns).toBe(2);
    expect(r!.creditedSeconds).toBe(160);
  });
});

describe("loginExtensions", () => {
  it("returns an empty map (and does not throw) when the table is missing", async () => {
    db.downtimeWindow.findMany.mockRejectedValue(new Error("table does not exist"));
    expect((await loginExtensions("g1", ["2026-12-15"])).size).toBe(0);
  });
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
