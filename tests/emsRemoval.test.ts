import { describe, it, expect, vi, beforeEach } from "vitest";

// EMS-driven removal (internship ended in EMS) and the fresh-start bulk revoke.
vi.mock("../src/core/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("../src/config/loader.js", () => ({
  org: { timezone: "Asia/Kolkata", projects: [], enforcement: { mode: "review", strikeLimit: 3, ackHours: 24 } },
}));
const terminationFindFirst = vi.fn(async () => null as unknown);
const terminationCreate = vi.fn(async () => ({}));
const warnFindMany = vi.fn(async () => [] as unknown[]);
const warnUpdate = vi.fn(async () => ({}));
const noteCreate = vi.fn(async () => ({}));
vi.mock("../src/core/db.js", () => ({
  prisma: {
    termination: { findFirst: terminationFindFirst, create: terminationCreate },
    member: { findUnique: vi.fn(async () => ({ fullName: "Asha Verma" })) },
    warn: { findMany: warnFindMany, update: warnUpdate },
    warnNote: { create: noteCreate },
  },
}));
const kick = vi.fn(async () => ({}));
const dm = vi.fn(async () => ({}));
let member: unknown = null;
let guild: unknown = null;
vi.mock("../src/core/botClient.js", () => ({ botClient: () => ({}), botGuild: () => guild }));
vi.mock("../src/services/notify.js", () => ({ notifyMember: vi.fn() }));
vi.mock("../src/services/calendar.js", () => ({ buildCalendars: vi.fn(async () => []) }));

const { removeMemberForEms, revokeAllWarnings, WarningError } = await import("../src/services/warnings.js");

beforeEach(() => {
  for (const f of [terminationFindFirst, terminationCreate, warnFindMany, warnUpdate, noteCreate, kick, dm]) f.mockClear();
  member = { kickable: true, kick, send: dm };
  guild = { members: { fetch: vi.fn(async () => member) } };
  terminationFindFirst.mockResolvedValue(null);
});

describe("removeMemberForEms", () => {
  it("DMs, kicks and records a Termination by EMS", async () => {
    const r = await removeMemberForEms("g1", "u1", "Your internship was terminated.", "EMS");
    expect(r).toEqual({ removed: true, alreadyGone: false, error: null });
    expect(dm).toHaveBeenCalledTimes(1);
    expect(kick).toHaveBeenCalledWith("Your internship was terminated.");
    expect(terminationCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: "u1", by: "EMS", kicked: true }) });
  });
  it("someone no longer in the server counts as removed; recorded once only", async () => {
    guild = { members: { fetch: vi.fn(async () => { throw new Error("Unknown Member"); }) } };
    expect(await removeMemberForEms("g1", "u1", "Terminated.", "EMS")).toEqual({ removed: true, alreadyGone: true, error: null });
    expect(terminationCreate).toHaveBeenCalledTimes(1);
    terminationFindFirst.mockResolvedValueOnce({ id: 9 });
    await removeMemberForEms("g1", "u1", "Terminated.", "EMS");
    expect(terminationCreate).toHaveBeenCalledTimes(1);
    expect(kick).not.toHaveBeenCalled();
  });
  it("a member the bot cannot kick → removed false with the reason", async () => {
    member = { kickable: false, kick, send: dm };
    const r = await removeMemberForEms("g1", "u1", "Terminated.", "EMS");
    expect(r.removed).toBe(false);
    expect(r.error).toMatch(/permission/);
    expect(kick).not.toHaveBeenCalled();
  });
  it("throws WarningError when the bot is not connected", async () => {
    guild = null;
    await expect(removeMemberForEms("g1", "u1", "Terminated.", "EMS")).rejects.toBeInstanceOf(WarningError);
  });
});

describe("revokeAllWarnings", () => {
  it("revokes issued warnings, dismisses drafts, leaves EMS mirrors alone, notes each", async () => {
    warnFindMany.mockResolvedValueOnce([{ id: 1, status: "sent" }, { id: 2, status: "acknowledged" }, { id: 3, status: "proposed" }]);
    const r = await revokeAllWarnings("g1", "EMS fresh start", "Fresh start");
    expect(r).toEqual({ revoked: 2, dismissed: 1 });
    expect(warnFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { guildId: "g1", source: { not: "ems" }, status: { notIn: ["revoked", "dismissed"] } },
    }));
    expect(warnUpdate).toHaveBeenCalledWith({ where: { id: 3 }, data: { status: "dismissed", reviewedBy: "EMS fresh start" } });
    expect(noteCreate).toHaveBeenCalledTimes(3);
  });
});
