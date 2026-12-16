import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/core/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("../src/services/holidays.js", async (orig) => ({ ...(await orig<object>()), holidayMap: vi.fn(async () => new Map()) }));
vi.mock("../src/services/attendance.js", () => ({ pendingOpenSeconds: vi.fn(async () => new Map()) }));

const db = {
  attendance: { findFirst: vi.fn() },
  voiceSession: { findFirst: vi.fn() },
  downtimeWindow: { findMany: vi.fn() },
};
vi.mock("../src/core/db.js", () => ({ prisma: db }));

const { line } = await import("../src/services/hoursDigest.js");
const { hoursEmbed } = await import("../src/services/voiceSummary.js");
const { tzDayStartUtc } = await import("../src/lib/time.js");

const DAY = "2026-12-15";
const at = (hhmm: string) => new Date(tzDayStartUtc(DAY).getTime() + (Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3))) * 60_000);
// Outage 12:52-14:09 IST = 77 min before 14:00 -> cutoff moves by 67 min 5 s (to 15:07:05).
const OUTAGE = { startAt: new Date("2026-12-15T07:22:55Z"), endAt: new Date("2026-12-15T08:39:55Z") };

describe("hoursDigest line(): outage-extended cutoff", () => {
  const member = (join: string, extra?: number) =>
    ({
      userId: "u", fullName: "Asha", batch: null, project: "p", module: null,
      days: [{ day: DAY, status: "partial", seconds: 6 * 3600, firstJoinAt: at(join), onTime: true, ...(extra ? { loginExtraSec: extra } : {}) }],
    }) as never;

  it("is not late when the join is within the extended cutoff", () => {
    const r = line(member("15:05", 67 * 60 + 5), 5.5 * 3600, 14 * 60, DAY);
    expect(r.text).not.toContain("late");
    expect(r.order).toBe(1);
  });

  it("reports lateness against the extended cutoff", () => {
    const r = line(member("15:17", 67 * 60 + 5), 5.5 * 3600, 14 * 60, DAY);
    expect(r.text).toContain("late by 10 min");
  });

  it("still uses the plain cutoff without an outage", () => {
    expect(line(member("14:10"), 5.5 * 3600, 14 * 60, DAY).text).toContain("late by 10 min");
  });
});

describe("voiceSummary hoursEmbed(): outage-extended cutoff", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(at("18:00"));
    for (const g of Object.values(db)) for (const f of Object.values(g)) (f as ReturnType<typeof vi.fn>).mockReset();
    db.attendance.findFirst.mockResolvedValue({ seconds: 6 * 3600 });
    db.downtimeWindow.findMany.mockResolvedValue([OUTAGE]);
  });

  const desc = async (join: string) => {
    db.voiceSession.findFirst.mockImplementation(async (a: { where: { leftAt?: null } }) => (a.where.leftAt === null ? null : { joinedAt: at(join) }));
    return (await hoursEmbed("g1", "u", { name: "Asha" })).data.description ?? "";
  };

  it("on time at 15:05 with the cutoff moved to 15:07", async () => {
    const d = await desc("15:05");
    expect(d).toContain("(on time)");
    expect(d).not.toContain("late");
  });

  it("late at 15:17, measured from 15:07", async () => {
    expect(await desc("15:17")).toContain("late by 10 min");
  });
});
