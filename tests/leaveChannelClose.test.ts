import { describe, it, expect, vi, beforeEach } from "vitest";

// Rejected leave channels stay open at least 6 hours; the close survives restarts (user 2026-12-13).
vi.mock("../src/core/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
const store = new Map<string, string>();
vi.mock("../src/core/db.js", () => ({
  prisma: {
    botSetting: {
      upsert: vi.fn(async ({ where: { key }, create }: { where: { key: string }; create: { value: string } }) => { store.set(key, create.value); return {}; }),
      findMany: vi.fn(async ({ where: { key: { startsWith } } }: { where: { key: { startsWith: string } } }) =>
        [...store].filter(([k]) => k.startsWith(startsWith)).map(([key, value]) => ({ key, value }))),
      delete: vi.fn(async ({ where: { key } }: { where: { key: string } }) => { store.delete(key); return {}; }),
    },
  },
}));

const { rejectCloseHours, scheduleLeaveChannelClose, closeDueLeaveChannels } = await import("../src/services/leaveChannelClose.js");

const del = vi.fn(async () => ({}));
const channels = new Map<string, { delete: typeof del }>([["c1", { delete: del }], ["c2", { delete: del }]]);
const client = { guilds: { cache: new Map([["g1", { channels: { cache: channels, fetch: vi.fn(async () => null) } }]]) } } as never;
const NOW = new Date("2026-12-13T10:00:00Z");

beforeEach(() => { store.clear(); del.mockClear(); });

describe("rejectCloseHours", () => {
  it("is 6 by default and never shorter; longer values are kept", () => {
    expect(rejectCloseHours({})).toBe(6);
    expect(rejectCloseHours({ LEAVE_REJECT_CLOSE_HOURS: "" })).toBe(6);
    expect(rejectCloseHours({ LEAVE_REJECT_CLOSE_HOURS: "2" })).toBe(6);
    expect(rejectCloseHours({ LEAVE_REJECT_CLOSE_HOURS: "abc" })).toBe(6);
    expect(rejectCloseHours({ LEAVE_REJECT_CLOSE_HOURS: "12" })).toBe(12);
  });
});

describe("closeDueLeaveChannels", () => {
  it("keeps a channel until its time, then deletes it once", async () => {
    await scheduleLeaveChannelClose("g1", "c1", new Date(NOW.getTime() + 6 * 3_600_000));
    expect(await closeDueLeaveChannels(client, NOW)).toBe(0);
    expect(del).not.toHaveBeenCalled();
    expect(await closeDueLeaveChannels(client, new Date(NOW.getTime() + 6 * 3_600_000 + 1))).toBe(1);
    expect(del).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
    expect(await closeDueLeaveChannels(client, new Date(NOW.getTime() + 7 * 3_600_000))).toBe(0);
  });
  it("a channel already gone just drops its record; a failed delete is retried", async () => {
    await scheduleLeaveChannelClose("g1", "gone", NOW);
    await scheduleLeaveChannelClose("g1", "c2", NOW);
    del.mockRejectedValueOnce(new Error("Missing Permissions"));
    expect(await closeDueLeaveChannels(client, NOW)).toBe(0);
    expect([...store.keys()]).toEqual(["leaveClose:c2"]);
    expect(await closeDueLeaveChannels(client, NOW)).toBe(1);
    expect(store.size).toBe(0);
  });
});
