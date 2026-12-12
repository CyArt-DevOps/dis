import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/core/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const findUnique = vi.fn();
const updateMany = vi.fn();
vi.mock("../src/core/db.js", () => ({ prisma: { warn: { findUnique, updateMany } } }));
const enqueueEvent = vi.fn(async () => {});
vi.mock("../src/services/emsOutbox.js", () => ({ enqueueEvent }));

const { warningAckHandler } = await import("../src/services/warnings.js");

const USER = "200000000000000001";
function press(id: number) {
  const i = {
    customId: `warn:ack:${id}`,
    user: { id: USER },
    isButton: () => true,
    reply: vi.fn(async () => {}),
    update: vi.fn(async () => {}),
    followUp: vi.fn(async () => {}),
  };
  return i;
}
const base = { id: 5, userId: USER, kind: "team", source: "ems", externalUid: "0f8fad5b-d9cb-469f-a165-70867728950e", ackDueAt: new Date(Date.now() + 3600_000) };

beforeEach(() => {
  findUnique.mockReset();
  updateMany.mockReset();
  enqueueEvent.mockClear();
});

describe("warningAckHandler", () => {
  it("an EMS warning: acknowledged, and EMS is told (warning.acknowledged)", async () => {
    findUnique.mockResolvedValue({ ...base, status: "sent" });
    updateMany.mockResolvedValue({ count: 1 });
    const i = press(5);
    await warningAckHandler.handle(i as never);
    expect(updateMany.mock.calls[0]![0].where).toEqual({ id: 5, status: { notIn: ["acknowledged", "revoked", "dismissed", "ack-missed"] } });
    expect(enqueueEvent).toHaveBeenCalledWith("warning.acknowledged", expect.objectContaining({ uid: base.externalUid, discordUserId: USER }));
    expect(i.update).toHaveBeenCalled();
  });
  it("closed at its deadline (ack-missed) → refused, EMS not told", async () => {
    findUnique.mockResolvedValue({ ...base, status: "ack-missed" });
    updateMany.mockResolvedValue({ count: 0 });
    const i = press(5);
    await warningAckHandler.handle(i as never);
    expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "This warning is closed, so it can no longer be acknowledged." }));
    expect(enqueueEvent).not.toHaveBeenCalled();
  });
  it("a bot-issued warning is acknowledged without an EMS event", async () => {
    findUnique.mockResolvedValue({ ...base, source: "command", externalUid: null, status: "sent" });
    updateMany.mockResolvedValue({ count: 1 });
    await warningAckHandler.handle(press(5) as never);
    expect(enqueueEvent).not.toHaveBeenCalled();
  });
  it("someone else's warning → refused", async () => {
    findUnique.mockResolvedValue({ ...base, userId: "999999999999999999", status: "sent" });
    const i = press(5);
    await warningAckHandler.handle(i as never);
    expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "This warning isn't addressed to you." }));
    expect(updateMany).not.toHaveBeenCalled();
  });
});
