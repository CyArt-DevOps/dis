import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Automatic leave review (feature/hrbot-integration): decisions act through HR's own path; exam leave is a
// conversation (timetable → subjects → Agree / Disagree on the offered exam days).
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
vi.mock("../src/lib/rbac.js", () => ({ isStaff: (m: { staff?: boolean }) => Boolean(m?.staff) }));
vi.mock("../src/ai/leaveDecider.js", async (orig) => {
  const real = await orig<typeof import("../src/ai/leaveDecider.js")>();
  return { ...real, decideLeave: vi.fn() };
});

const { autoReviewLeave, kindOf, documentOf, onLeaveChannelMessage, reviewPendingLeaves, leaveOfferHandler, AUTO_LABEL } = await import("../src/interactions/leaveAuto.js");

const send = vi.fn(async () => ({}));
const channel = { isTextBased: () => true, send };
const me = { id: "bot", displayName: "Test Back-Up" };
const guild = { id: "g1", members: { me, fetch: vi.fn(async (id: string) => ({ id, staff: id === "hr" })) }, channels: { cache: new Map([["c1", channel]]), fetch: vi.fn(async () => channel) } } as never;
const pending = { id: 2, guildId: "g1", userId: "u1", type: "exam", halfDay: false, startAt: new Date("2026-12-16T18:30:00Z"), endAt: new Date("2026-12-17T18:29:00Z"), reason: "Maths Exam", createdAt: new Date("2026-12-12T20:08:58Z"), channelId: "c1", status: "pending" };
const review = vi.fn();
const decision = (outcome: string, message: string, extra: object = {}) => ({ outcome, message, trail: [], reasonChecked: false, ...extra });
const lastContent = () => (send.mock.calls.at(-1)?.[0] as { content: string }).content;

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

  it("asks for the document and keeps the request pending", async () => {
    review.mockResolvedValue(decision("ask_document", "Please upload your official exam timetable."));
    await autoReviewLeave(guild, 2, { review });
    expect(lastContent()).toBe("<@u1> Please upload your official exam timetable.");
    expect(decideRow).not.toHaveBeenCalled();
    expect(JSON.parse(settings.get("leaveAuto:2")!)).toMatchObject({ attempts: 0, last: "ask_document" });
  });

  it("approves through HR's path, labelled as automatic", async () => {
    review.mockResolvedValue(decision("approve", "Your exam leave is approved for 17 Dec 2026.", { approvedDays: ["2026-12-17"] }));
    const result = { userId: "u1", status: "approved" };
    decideRow.mockResolvedValue(result);
    await autoReviewLeave(guild, 2, { review, document: { mediaType: "image/png", base64: "x" } });
    expect(decideRow).toHaveBeenCalledWith(2, true, "bot", ["2026-12-17"]);
    expect(announce).toHaveBeenCalledWith(me, 2, result, true, ["2026-12-17"], AUTO_LABEL);
  });

  it("a common timetable asks for subjects and keeps the timetable read for the next step", async () => {
    const doc = { text: "UNIVERSITY ...", lines: [], confidence: 1, chars: 100 };
    review.mockResolvedValueOnce(decision("ask_subjects", "Please reply with your subjects", { documentText: doc }));
    await autoReviewLeave(guild, 2, { review, document: { mediaType: "image/png", base64: "x" } });
    expect(JSON.parse(settings.get("leaveAuto:2")!)).toMatchObject({ last: "ask_subjects", doc: { text: "UNIVERSITY ..." } });
    review.mockResolvedValueOnce(decision("approve", "ok", { approvedDays: ["2026-12-17"] }));
    decideRow.mockResolvedValue({ userId: "u1", status: "approved" });
    await autoReviewLeave(guild, 2, { review, subjects: ["Machine Learning"] });
    expect(review.mock.calls[1][0]).toMatchObject({ subjects: ["Machine Learning"], documentText: { text: "UNIVERSITY ..." } });
    expect(review.mock.calls[1][0].document).toBeUndefined();
  });

  it("offers exam days with Agree / Disagree buttons", async () => {
    review.mockResolvedValue(decision("offer_days", "We can give you exam leave for: 19 Dec 2026.", { offeredDays: ["2026-12-19"] }));
    await autoReviewLeave(guild, 2, { review });
    const msg = send.mock.calls.at(-1)?.[0] as { components: { components: { data: { custom_id: string; label: string } }[] }[] };
    expect(msg.components[0]!.components.map((b) => [b.data.custom_id, b.data.label])).toEqual([["leaveOffer:agree:2", "Agree"], ["leaveOffer:disagree:2", "Disagree"]]);
    expect(JSON.parse(settings.get("leaveAuto:2")!)).toMatchObject({ last: "offer_days", offeredDays: ["2026-12-19"] });
  });

  it("an exception pings HR once and leaves the request pending", async () => {
    review.mockResolvedValue(decision("exception", "Family events are reviewed individually."));
    await autoReviewLeave(guild, 2, { review });
    await autoReviewLeave(guild, 2, { review });
    expect(send).toHaveBeenCalledTimes(1);
    expect(lastContent()).toContain("<@&999> this request needs a decision");
  });

  it("a replay posts in the thread only: no mention, no DM / close (announce)", async () => {
    settings.set("replayRow:2", "886");
    review.mockResolvedValue(decision("reject", "Thank you for raising ..."));
    decideRow.mockResolvedValue({ userId: "u1", status: "rejected" });
    await autoReviewLeave(guild, 2, { review });
    expect(lastContent()).toBe("Thank you for raising ...");
    expect(decideRow).toHaveBeenCalledWith(2, false, "bot", undefined);
    expect(announce).not.toHaveBeenCalled();
  });

  it("tries every document in the ticket: an unreadable newer photo does not hide the real timetable", async () => {
    const files = [
      { url: "http://x/photo.jpg", contentType: "image/jpeg", size: 10, name: "photo.jpg" },
      { url: "http://x/datesheet.pdf", contentType: "application/pdf", size: 10, name: "datesheet.pdf" },
    ];
    const messages = new Map([
      ["m2", { author: { id: "u1" }, createdTimestamp: 2, attachments: new Map([["a", files[0]]]) }],
      ["m1", { author: { id: "u1" }, createdTimestamp: 1, attachments: new Map([["b", files[1]]]) }],
    ]);
    Object.assign(channel, { messages: { fetch: vi.fn(async () => messages) } });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (u) => new Response(String(u).endsWith(".pdf") ? "PDF" : "JPG"));
    review.mockImplementation(async (req: { document?: { base64: string } }) =>
      Buffer.from(req.document!.base64, "base64").toString() === "PDF"
        ? decision("approve", "ok", { approvedDays: ["2026-12-17"] })
        : decision("ask_document", "not a timetable"));
    decideRow.mockResolvedValue({ userId: "u1", status: "approved" });
    await autoReviewLeave(guild, 2, { review, lookForDocument: true });
    expect(review).toHaveBeenCalledTimes(2);
    expect(decideRow).toHaveBeenCalledWith(2, true, "bot", ["2026-12-17"]);
    fetchMock.mockRestore();
    delete (channel as { messages?: unknown }).messages;
  });

  it("skips requests that are no longer pending, and never throws", async () => {
    leaveFindUnique.mockResolvedValueOnce({ ...pending, status: "approved" });
    expect(await autoReviewLeave(guild, 2, { review })).toBeNull();
    review.mockRejectedValueOnce(new Error("boom"));
    expect(await autoReviewLeave(guild, 2, { review })).toBeNull();
  });
});

describe("channel messages", () => {
  const msg = (o: object) => ({ guild, channelId: "c1", author: { id: "u1", bot: false }, attachments: new Map(), content: "", ...o }) as never;
  it("ignores bots and other people (outside a replay)", async () => {
    leaveFindFirst.mockResolvedValue(pending);
    await onLeaveChannelMessage(msg({ author: { id: "u1", bot: true } }));
    expect(leaveFindFirst).not.toHaveBeenCalled();
    await onLeaveChannelMessage(msg({ author: { id: "u2", bot: false }, content: "Machine Learning" }));
    expect(leaveFindUnique).not.toHaveBeenCalled();
  });
  it("while subjects are asked for, the reply is taken as the subjects", async () => {
    leaveFindFirst.mockResolvedValue(pending);
    settings.set("leaveAuto:2", JSON.stringify({ attempts: 0, last: "ask_subjects", doc: { text: "T", lines: [], confidence: 1, chars: 1 } }));
    const { decideLeave } = await import("../src/ai/leaveDecider.js");
    (decideLeave as ReturnType<typeof vi.fn>).mockResolvedValue(decision("approve", "ok", { approvedDays: ["2026-12-17"] }));
    decideRow.mockResolvedValue({ userId: "u1", status: "approved" });
    await onLeaveChannelMessage(msg({ content: "Machine Learning, Cloud Computing" }));
    expect((decideLeave as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]).toMatchObject({ subjects: ["Machine Learning", "Cloud Computing"] });
  });
  it("reviews pending requests nobody answered yet, once", async () => {
    leaveFindMany.mockResolvedValueOnce([{ id: 2 }, { id: 3 }]);
    settings.set("leaveAuto:3", JSON.stringify({ attempts: 0, last: "exception" }));
    const { decideLeave } = await import("../src/ai/leaveDecider.js");
    (decideLeave as ReturnType<typeof vi.fn>).mockResolvedValue(decision("ask_document", "Upload it."));
    expect(await reviewPendingLeaves(guild)).toBe(1);
  });
});

describe("Agree / Disagree", () => {
  const press = (customId: string, userId = "u1") => {
    const i = {
      isButton: () => true, customId, guild, user: { id: userId }, message: { edit: vi.fn(async () => ({})) },
      reply: vi.fn(async () => ({})), deferUpdate: vi.fn(async () => ({})), followUp: vi.fn(async () => ({})),
    };
    return { i, run: () => leaveOfferHandler.handle(i as never) };
  };
  beforeEach(() => settings.set("leaveAuto:2", JSON.stringify({ attempts: 0, last: "offer_days", offeredDays: ["2026-12-19"] })));

  it("matches only its own buttons", () => {
    expect(leaveOfferHandler.matches({ isButton: () => true, customId: "leaveOffer:agree:2" } as never)).toBe(true);
    expect(leaveOfferHandler.matches({ isButton: () => true, customId: "leave:approve:2" } as never)).toBe(false);
  });
  it("Agree approves the offered days and removes the buttons", async () => {
    decideRow.mockResolvedValue({ userId: "u1", status: "approved" });
    const { i, run } = press("leaveOffer:agree:2");
    await run();
    expect(decideRow).toHaveBeenCalledWith(2, true, "bot", ["2026-12-19"]);
    expect(i.message.edit).toHaveBeenCalledWith({ components: [] });
    expect(lastContent()).toContain("approved for 19 Dec 2026");
  });
  it("Disagree declines kindly, with the reason and what to do", async () => {
    decideRow.mockResolvedValue({ userId: "u1", status: "rejected" });
    await press("leaveOffer:disagree:2").run();
    expect(decideRow).toHaveBeenCalledWith(2, false, "bot", undefined);
    expect(lastContent()).toMatch(/Thank you for raising your exam leave request[\s\S]*\*\*Why:\*\*[\s\S]*\*\*What you can do:\*\*/);
  });
  it("someone else cannot answer for the intern", async () => {
    const { i, run } = press("leaveOffer:agree:2", "u2");
    await run();
    expect(i.reply).toHaveBeenCalled();
    expect(decideRow).not.toHaveBeenCalled();
  });
});
