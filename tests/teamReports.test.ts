import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/config/env.js", () => ({ env: { DISCORD_GUILD_ID: "g1", EMS_API_URL: "http://ems", INTEGRATION_SECRET: "s" } }));
vi.mock("../src/core/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

type Row = Record<string, unknown> & { id: number; status: string; externalUid: string };
let rows: Row[] = [];
const find = (where: Record<string, unknown>) =>
  rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ?? null;
const inStatus = (r: Row, w: { status?: { in?: string[] } }) => !w.status?.in || w.status.in.includes(r.status);
vi.mock("../src/core/db.js", () => ({
  prisma: {
    warn: {
      findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => find(where)),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const r = { id: rows.length + 1, ...data } as Row;
        rows.push(r);
        return r;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: number }; data: Record<string, unknown> }) => Object.assign(find(where)!, data)),
      updateMany: vi.fn(async ({ where, data }: { where: { id: number; status?: { in?: string[] } }; data: Record<string, unknown> }) => {
        const r = find({ id: where.id });
        if (!r || !inStatus(r, where)) return { count: 0 };
        Object.assign(r, data);
        return { count: 1 };
      }),
    },
  },
}));
let delivery: { via: string; channelId: string | null; messageId: string | null } = { via: "dm", channelId: "c1", messageId: "m1" };
const notifyMember = vi.fn(async () => delivery);
vi.mock("../src/services/notify.js", () => ({ notifyMember }));
const emsPost = vi.fn();
vi.mock("../src/services/emsClient.js", () => ({ emsPost, integrationEnabled: () => true }));
vi.mock("../src/services/warnings.js", () => ({ WARN_ACK_PREFIX: "warn:ack:" }));

const chSend = vi.fn(async () => ({}));
const userSend = vi.fn(async () => ({}));
let online = true;
let ticketChannel: unknown = { isTextBased: () => true, send: chSend };
const guild = { channels: { fetch: vi.fn(async () => ticketChannel) } };
vi.mock("../src/core/botClient.js", () => ({
  botClient: () => (online ? { users: { fetch: async () => ({ send: userSend }) }, channels: { fetch: async () => null } } : null),
  botGuild: () => (online ? guild : null),
}));

const T = await import("../src/services/teamReports.js");

const UID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const MEMBER = "200000000000000001";
const LEAD = "200000000000000002";
const input = { uid: UID, discordUserId: MEMBER, title: "Formal warning", body: "Press Acknowledge by {deadline}.", reason: "Not working", ackHours: 24 };
const NOW = new Date("2026-12-16T06:00:00Z");

beforeEach(() => {
  rows = [];
  delivery = { via: "dm", channelId: "c1", messageId: "m1" };
  online = true;
  ticketChannel = { isTextBased: () => true, send: chSend };
  process.env.TEAM_REPORTS_AUTO = "true";
  for (const f of [notifyMember, emsPost, chSend, userSend]) f.mockClear();
});

describe("mentionedMemberIds / replyFor", () => {
  it("reads <@id> and <@!id> once each, in order, without the reporter", () => {
    expect(T.mentionedMemberIds(`<@${MEMBER}> and <@!${LEAD}> and <@${MEMBER}> and <@&123456789012345678>`, [LEAD])).toEqual([MEMBER]);
  });
  it("one member: EMS's message; several: one line each by name; then the missed-anyone hint", () => {
    expect(T.replyFor([{ memberId: MEMBER, result: "warned", message: "Thank you." }])).toBe(`Thank you.\n\n${T.MISSED_HINT}`);
    expect(T.replyFor([
      { memberId: MEMBER, result: "warned", message: "Sent.", name: "Asha" },
      { memberId: LEAD, result: "not_allowed", message: "HR will look." },
    ])).toBe(`• Asha: Sent.\n• <@${LEAD}>: HR will look.\n\n${T.MISSED_HINT}`);
    expect(T.replyFor([])).toBe(T.ASK_FOR_MENTIONS);
  });
});

describe("reportInactiveMember (ticket entry point)", () => {
  it("switched off → not handled, nothing sent to EMS", async () => {
    process.env.TEAM_REPORTS_AUTO = "false";
    const out = await T.reportInactiveMember({ reporterId: LEAD, text: "Asha Rao is not working" });
    expect(out.handled).toBe(false);
    expect(emsPost).not.toHaveBeenCalled();
  });
  it("sends the ticket's words and its mentions (not the reporter) to EMS in one call", async () => {
    emsPost.mockResolvedValueOnce({ results: [
      { memberDiscordId: MEMBER, result: "warned", message: "Sent.", name: "Asha" },
      { memberDiscordId: "300000000000000003", result: "terminated", message: "Ravi was removed.", name: "Ravi" },
    ], found: 2 });
    const out = await T.reportInactiveMember({ reporterId: LEAD, text: `<@${LEAD}> <@${MEMBER}> and Ravi Kumar are not working`, subject: "Inactive members", ticketChannelId: "400000000000000004" });
    expect(emsPost).toHaveBeenCalledTimes(1);
    expect(emsPost.mock.calls[0]![0]).toBe("/team-reports/from-text");
    expect(emsPost.mock.calls[0]![1]).toEqual({ reporterDiscordId: LEAD, text: `<@${LEAD}> <@${MEMBER}> and Ravi Kumar are not working`, mentionedIds: [MEMBER], ticketRef: "400000000000000004", subject: "Inactive members" });
    expect(out).toMatchObject({ handled: true, toHr: false });
    expect(out.reply).toBe(`• Asha: Sent.\n• Ravi was removed.\n\n${T.MISSED_HINT}`);
  });
  it("a member EMS could not act on → toHr", async () => {
    emsPost.mockResolvedValueOnce({ results: [{ memberDiscordId: MEMBER, result: "not_allowed", message: "HR." }] });
    expect((await T.reportInactiveMember({ reporterId: LEAD, text: "x" })).toHr).toBe(true);
  });
  it("nobody found → asks for full names or @mentions (not HR)", async () => {
    emsPost.mockResolvedValueOnce({ results: [], found: 0, result: "none_found", message: "x" });
    expect(await T.reportInactiveMember({ reporterId: LEAD, text: "some members are not working" })).toMatchObject({ handled: true, toHr: false, reply: T.ASK_FOR_MENTIONS });
  });
  it("EMS down → to HR, never throws", async () => {
    emsPost.mockRejectedValueOnce(new Error("EMS 503"));
    expect(await T.reportInactiveMember({ reporterId: LEAD, text: "Asha" })).toMatchObject({ handled: true, toHr: true });
  });
});

describe("remindTeamWarning", () => {
  it("open warning → DM or thread with the button; closed → nothing", async () => {
    await T.deliverTeamWarning(input, NOW);
    notifyMember.mockClear();
    delivery = { via: "thread", channelId: "t1", messageId: "m3" };
    expect(await T.remindTeamWarning(UID, "Reminder")).toEqual({ via: "thread" });
    const payload = (notifyMember.mock.calls[0] as unknown[])[2] as { components: { components: { data: { custom_id: string } }[] }[] };
    expect(payload.components[0]!.components[0]!.data.custom_id).toBe("warn:ack:1");
    rows[0]!.status = "acknowledged";
    expect(await T.remindTeamWarning(UID, "Reminder")).toEqual({ via: "none" });
  });
});

describe("deliverTeamWarning", () => {
  it("creates the copy and DMs it with an Acknowledge button; the deadline is filled in", async () => {
    const out = await T.deliverTeamWarning(input, NOW);
    expect(out).toMatchObject({ delivered: true, via: "dm", warnId: 1, deliveredAt: NOW.toISOString(), ackDueAt: "2026-12-17T06:00:00.000Z" });
    expect(rows[0]).toMatchObject({ source: "ems", kind: "team", status: "sent", externalUid: UID, dmMessageId: "m1" });
    const payload = (notifyMember.mock.calls[0] as unknown[])[2] as { embeds: { data: { description: string } }[]; components: { components: { data: { custom_id: string } }[] }[] };
    expect(payload.embeds[0]!.data.description).toBe(`Press Acknowledge by <t:${Math.floor(Date.parse("2026-12-17T06:00:00Z") / 1000)}:f>.`);
    expect(payload.components[0]!.components[0]!.data.custom_id).toBe("warn:ack:1");
  });
  it("same uid again → no second message", async () => {
    await T.deliverTeamWarning(input, NOW);
    const again = await T.deliverTeamWarning(input, new Date(NOW.getTime() + 60_000));
    expect(again).toMatchObject({ delivered: true, warnId: 1, deliveredAt: NOW.toISOString() });
    expect(notifyMember).toHaveBeenCalledTimes(1);
  });
  it("not deliverable (DMs closed, no thread) → delivered false, retried on the next call", async () => {
    delivery = { via: "none", channelId: null, messageId: null };
    expect(await T.deliverTeamWarning(input, NOW)).toMatchObject({ delivered: false, reason: "not_deliverable" });
    expect(rows[0]!.status).toBe("dm-failed");
    delivery = { via: "thread", channelId: "t1", messageId: "m2" };
    expect(await T.deliverTeamWarning(input, NOW)).toMatchObject({ delivered: true, via: "thread", warnId: 1 });
  });
  it("bot offline → TeamReportError bot_offline", async () => {
    online = false;
    await expect(T.deliverTeamWarning(input, NOW)).rejects.toMatchObject({ code: "bot_offline" });
  });
});

describe("expireTeamWarning / ackTeamWarning", () => {
  it("not acknowledged → expired (closed), and stays expired", async () => {
    await T.deliverTeamWarning(input, NOW);
    expect(await T.expireTeamWarning(UID)).toEqual({ status: "expired" });
    expect(rows[0]!.status).toBe("ack-missed");
    expect(await T.expireTeamWarning(UID)).toEqual({ status: "expired" });
  });
  it("acknowledged before the deadline sweep → EMS is told so, nothing closed", async () => {
    await T.deliverTeamWarning(input, NOW);
    rows[0]!.status = "acknowledged";
    rows[0]!.acknowledgedAt = new Date("2026-12-16T09:00:00Z");
    expect(await T.expireTeamWarning(UID)).toEqual({ status: "acknowledged", acknowledgedAt: "2026-12-16T09:00:00.000Z" });
  });
  it("unknown uid → not_found", async () => {
    await expect(T.expireTeamWarning(UID)).rejects.toMatchObject({ code: "not_found" });
  });
  it("acknowledged on the email page → copy acknowledged; after expiry it stays closed", async () => {
    await T.deliverTeamWarning(input, NOW);
    expect(await T.ackTeamWarning(UID, NOW)).toEqual({ status: "acknowledged" });
    rows[0]!.status = "ack-missed";
    expect(await T.ackTeamWarning(UID, NOW)).toEqual({ status: "ack-missed" });
  });
});

describe("notifyReporter", () => {
  it("posts in the ticket, mentioning the reporter only", async () => {
    expect(await T.notifyReporter({ channelId: "400000000000000004", reporterDiscordId: LEAD, content: "Done." })).toEqual({ via: "ticket" });
    expect(chSend).toHaveBeenCalledWith({ content: `<@${LEAD}> Done.`, allowedMentions: { users: [LEAD] } });
  });
  it("ticket gone → DM to the reporter", async () => {
    ticketChannel = null;
    expect(await T.notifyReporter({ channelId: "400000000000000004", reporterDiscordId: LEAD, content: "Done." })).toEqual({ via: "dm" });
    expect(userSend).toHaveBeenCalled();
  });
});
