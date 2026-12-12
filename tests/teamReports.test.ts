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
  it("one member: EMS's message as is; several: one line each by name", () => {
    expect(T.replyFor([{ memberId: MEMBER, result: "warned", message: "Thank you." }])).toBe("Thank you.");
    expect(T.replyFor([
      { memberId: MEMBER, result: "warned", message: "Sent.", name: "Asha" },
      { memberId: LEAD, result: "not_allowed", message: "HR will look." },
    ])).toBe(`• Asha: Sent.\n• <@${LEAD}>: HR will look.`);
    expect(T.replyFor([])).toBe(T.ASK_FOR_MENTIONS);
  });
});

describe("reportInactiveMember (ticket entry point)", () => {
  it("switched off → not handled, nothing sent to EMS", async () => {
    process.env.TEAM_REPORTS_AUTO = "false";
    const out = await T.reportInactiveMember({ reporterId: LEAD, memberIds: [MEMBER], reason: "Not working for a week" });
    expect(out.handled).toBe(false);
    expect(emsPost).not.toHaveBeenCalled();
  });
  it("one EMS report per member; a refusal sends the ticket to HR", async () => {
    emsPost.mockResolvedValueOnce({ result: "warned", message: "Sent.", name: "Asha" }).mockResolvedValueOnce({ result: "not_allowed", message: "HR." });
    const out = await T.reportInactiveMember({ reporterId: LEAD, memberIds: [MEMBER, LEAD, "300000000000000003"], reason: "Not working", ticketChannelId: "400000000000000004" });
    expect(emsPost).toHaveBeenCalledTimes(2); // the reporter is never reported
    expect(emsPost.mock.calls[0]![1]).toEqual({ reporterDiscordId: LEAD, memberDiscordId: MEMBER, reason: "Not working", ticketRef: "400000000000000004" });
    expect(out).toMatchObject({ handled: true, toHr: true });
    expect(out.results.map((r) => r.result)).toEqual(["warned", "not_allowed"]);
  });
  it("EMS down → result error, to HR, never throws", async () => {
    emsPost.mockRejectedValueOnce(new Error("EMS 503"));
    const out = await T.reportInactiveMember({ reporterId: LEAD, memberIds: [MEMBER], reason: "Not working" });
    expect(out.results[0]).toMatchObject({ result: "error" });
    expect(out.toHr).toBe(true);
  });
  it("no mentions → asks the reporter to mention the members", async () => {
    const out = await T.reportInactiveMember({ reporterId: LEAD, memberIds: [], reason: "Jayraj and Keerthana are not working" });
    expect(out).toMatchObject({ handled: true, toHr: false, reply: T.ASK_FOR_MENTIONS });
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
