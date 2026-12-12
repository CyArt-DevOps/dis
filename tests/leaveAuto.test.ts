import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Automatic leave review (feature/hrbot-integration): decisions act through HR's own path.
vi.mock("../src/core/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const leaveFindUnique = vi.fn();
const leaveFindMany = vi.fn(async () => [] as unknown[]);
const leaveFindFirst = vi.fn();
const settings = new Map<string, string>();
vi.mock("../src/core/db.js", () => ({
  prisma: {
    leaveRequest: { findUnique: leaveFindUnique, findMany: leaveFindMany, findFirst: leaveFindFirst },
    member: { findUnique: vi.fn(async () => ({ fullName: "Ravi Kumar" })) },
    botSetting: {
      findUnique: vi.fn(async ({ where: { key } }: { where: { key: string } }) => (settings.has(key) ? { key, value: settings.get(key)! } : null)),
      upsert: vi.fn(async ({ where: { key }, create }: { where: { key: string }; create: { value: string } }) => { settings.set(key, create.value); return {}; }),
    },
  },
}));
const decideRow = vi.fn();
vi.mock("../src/services/leave.js", () => ({ decideLeave: decideRow, staffRoleIdsForLeave: () => ["999"] }));
const announce = vi.fn(async () => {});
vi.mock("../src/interactions/leave.js", () => ({ announceLeaveDecision: announce }));
vi.mock("../src/ai/leaveDecider.js", () => ({ decideLeave: vi.fn() }));

const { autoReviewLeave, kindOf, documentOf, onLeaveChannelMessage, reviewPendingLeaves, AUTO_LABEL } = await import("../src/interactions/leaveAuto.js");

const send = vi.fn(async () => ({}));
const me = { id: "bot", displayName: "Test Back-Up" };
const guild = { id: "g1", members: { me }, channels: { cache: new Map([["c1", { send }]]) } } as never;
const pending = { id: 2, guildId: "g1", userId: "u1", type: "exam", halfDay: false, startAt: new Date("2026-12-16T18:30:00Z"), endAt: new Date("2026-12-17T18:29:00Z"), reason: "Maths Exam", createdAt: new Date("2026-12-12T20:08:58Z"), channelId: "c1", status: "pending" };
const review = vi.fn();

beforeEach(() => {
  process.env.LEAVE_AUTO = "true";
  settings.clear();
  for (const f of [leaveFindUnique, leaveFindFirst, decideRow, announce, send, review]) f.mockReset();
  leaveFindUnique.mockResolvedValue(pending);
  send.mockResolvedValue({});
});
afterEach(() => { delete process.env.LEAVE_AUTO; });

describe("helpers", () => {
  it("kindOf maps a half day and keeps the other types", () => {
    expect(kindOf({ type: "casual", halfDay: true })).toBe("half_day");
    expect(kindOf({ type: "exam" })).toBe("exam");
  });
  it("documentOf accepts images and PDFs up to 10 MB", () => {
    expect(documentOf({ contentType: "image/png", size: 100 })).toBe(true);
    expect(documentOf({ contentType: null, size: 100, name: "timetable.PDF" })).toBe(true);
    expect(documentOf({ contentType: "text/plain", size: 100, name: "a.txt" })).toBe(false);
    expect(documentOf({ contentType: "image/png", size: 11 * 1024 * 1024 })).toBe(false);
  });
});

describe("autoReviewLeave", () => {
  it("does nothing unless LEAVE_AUTO=true", async () => {
    delete process.env.LEAVE_AUTO;
    expect(await autoReviewLeave(guild, 2, { review })).toBeNull();
    expect(review).not.toHaveBeenCalled();
  });

  it("asks for the document in the channel and keeps the request pending", async () => {
    review.mockResolvedValue({ outcome: "ask_document", message: "Please upload your university exam timetable.", trail: [], reasonChecked: false });
    await autoReviewLeave(guild, 2, { review });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: "<@u1> Please upload your university exam timetable." }));
    expect(decideRow).not.toHaveBeenCalled();
    expect(JSON.parse(settings.get("leaveAuto:2")!)).toEqual({ attempts: 0, last: "ask_document" });
  });

  it("approves exam days through HR's path, labelled as automatic", async () => {
    review.mockResolvedValue({ outcome: "approve", message: "Exam leave approved for 2026-12-17.", approvedDays: ["2026-12-17"], trail: [], reasonChecked: false });
    const result = { userId: "u1", status: "approved" };
    decideRow.mockResolvedValue(result);
    await autoReviewLeave(guild, 2, { review, document: { mediaType: "image/png", base64: "x" } });
    expect(decideRow).toHaveBeenCalledWith(2, true, "bot", ["2026-12-17"]);
    expect(announce).toHaveBeenCalledWith(me, 2, result, true, ["2026-12-17"], AUTO_LABEL);
    expect(review.mock.calls[0][0]).toMatchObject({ id: 2, type: "exam", internName: "Ravi Kumar", document: { mediaType: "image/png" } });
  });

  it("rejects through HR's path with the reason posted first", async () => {
    review.mockResolvedValue({ outcome: "reject", message: "Casual leave must be requested at least 1 day in advance.", trail: [], reasonChecked: false });
    decideRow.mockResolvedValue({ userId: "u1", status: "rejected" });
    await autoReviewLeave(guild, 2, { review });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("at least 1 day in advance") }));
    expect(decideRow).toHaveBeenCalledWith(2, false, "bot", undefined);
  });

  it("an exception pings HR once and leaves the request pending", async () => {
    review.mockResolvedValue({ outcome: "exception", message: "Family events are reviewed individually.", trail: [], reasonChecked: false });
    await autoReviewLeave(guild, 2, { review });
    await autoReviewLeave(guild, 2, { review });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ content: expect.stringContaining("<@&999> this request needs a decision") });
    expect(decideRow).not.toHaveBeenCalled();
  });

  it("a refused document counts one attempt", async () => {
    review.mockResolvedValue({ outcome: "ask_document", message: "The timetable is not legible. Please upload a clearer one.", trail: [], reasonChecked: false });
    await autoReviewLeave(guild, 2, { review, document: { mediaType: "image/png", base64: "x" } });
    expect(JSON.parse(settings.get("leaveAuto:2")!).attempts).toBe(1);
    await autoReviewLeave(guild, 2, { review });
    expect(review.mock.calls[1][0].documentAttempts).toBe(1);
  });

  it("skips requests that are no longer pending, and never throws", async () => {
    leaveFindUnique.mockResolvedValueOnce({ ...pending, status: "approved" });
    expect(await autoReviewLeave(guild, 2, { review })).toBeNull();
    review.mockRejectedValueOnce(new Error("boom"));
    expect(await autoReviewLeave(guild, 2, { review })).toBeNull();
  });
});

describe("uploads and start-up", () => {
  it("ignores messages from others, bots and without a document", async () => {
    const base = { guild, channelId: "c1", author: { id: "u1", bot: false }, attachments: new Map() } as never;
    await onLeaveChannelMessage(base);
    expect(leaveFindFirst).not.toHaveBeenCalled();
    leaveFindFirst.mockResolvedValue(pending);
    await onLeaveChannelMessage({ ...(base as object), author: { id: "u2", bot: false }, attachments: new Map([["a", { contentType: "image/png", size: 10, url: "http://x" }]]) } as never);
    expect(leaveFindUnique).not.toHaveBeenCalled();
  });
  it("reviews pending requests nobody answered yet, once", async () => {
    leaveFindMany.mockResolvedValueOnce([{ id: 2 }, { id: 3 }]);
    settings.set("leaveAuto:3", JSON.stringify({ attempts: 0, last: "exception" }));
    const { decideLeave } = await import("../src/ai/leaveDecider.js");
    (decideLeave as ReturnType<typeof vi.fn>).mockResolvedValue({ outcome: "ask_document", message: "Upload it.", trail: [], reasonChecked: false });
    expect(await reviewPendingLeaves(guild)).toBe(1);
  });
});
