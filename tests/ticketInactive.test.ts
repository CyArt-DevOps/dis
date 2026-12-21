import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Inactive-member tickets (flowchart 2026-12-13): confirm who is meant (name / Discord id / email) before any warning.
vi.mock("../src/core/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const settings = new Map<string, string>();
const ticket = { id: 7, guildId: "g1", openerId: "u1", channelId: "c1", subject: "x", status: "open" };
const ticketFindUnique = vi.fn(async () => ticket as unknown);
const ticketFindFirst = vi.fn(async () => ({ id: 7, openerId: "u1", status: ticket.status }));
const tenureFind = vi.fn(async () => null as unknown);
const memberFindUnique = vi.fn(async () => null as unknown);
const memberFindMany = vi.fn(async () => [] as unknown[]);
vi.mock("../src/core/db.js", () => ({
  prisma: {
    ticket: { findUnique: ticketFindUnique, findFirst: ticketFindFirst },
    tenureCompletion: { findUnique: tenureFind },
    member: { findUnique: memberFindUnique, findMany: memberFindMany },
    botSetting: {
      findUnique: vi.fn(async ({ where: { key } }: { where: { key: string } }) => (settings.has(key) ? { key, value: settings.get(key)! } : null)),
      upsert: vi.fn(async ({ where: { key }, create }: { where: { key: string }; create: { value: string } }) => { settings.set(key, create.value); return {}; }),
    },
  },
}));
vi.mock("../src/config/loader.js", () => ({
  org: {
    batches: ["Batch 2025", "Batch 2026"],
    projects: [{ key: "op-sour", name: "Op Sour", modules: 2, podsPerModule: 10 }],
    categories: { managerOffice: { name: "MANAGER OFFICE", textChannels: ["manager-office"], voiceChannels: [] } },
  },
}));
vi.mock("../src/lib/rbac.js", () => ({ isStaff: (m: { staff?: boolean }) => Boolean(m?.staff) }));
const membership = vi.fn(() => ({}) as Record<string, unknown>);
vi.mock("../src/lib/membership.js", () => ({ deriveMembership: membership }));
const assignRoles = vi.fn(async () => ({ assigned: [], missing: [] }));
vi.mock("../src/services/onboarding.js", () => ({ assignRoles }));
const approvalsSend = vi.fn(async () => ({}));
vi.mock("../src/services/leave.js", () => ({ leaveApprovalsChannel: () => ({ send: approvalsSend }) }));
const emsEmail = vi.fn(async () => ({ email: null, source: null }) as Record<string, unknown>);
vi.mock("../src/services/memberEmail.js", () => ({ memberEmail: emsEmail }));
vi.mock("../src/services/notify.js", () => ({ dmPaused: () => false }));
const requestLetterhead = vi.fn(async (_: unknown) => ({ result: "unavailable", message: "not set" }) as Record<string, unknown>);
vi.mock("../src/services/letterhead.js", () => ({ requestLetterhead }));
const requestCompletion = vi.fn(async (_: unknown) => ({ result: "not_complete", message: "x" }) as Record<string, unknown>);
vi.mock("../src/services/completion.js", () => ({ requestCompletion }));

const resolveInactive = vi.fn(async (_: unknown) => null as unknown);
const reportInactive = vi.fn(async (_: unknown) => ({ handled: true, toHr: false, results: [], reply: "Asha Rao has been sent a formal warning." }) as unknown);
let teamOn = true;
vi.mock("../src/services/teamReports.js", async (orig) => ({
  ...(await orig<typeof import("../src/services/teamReports.js")>()),
  resolveInactiveMembers: resolveInactive,
  reportInactiveMember: reportInactive,
  teamReportsOn: () => teamOn,
}));

const { startTicketAuto, handleTicketReply, confirmsList } = await import("../src/interactions/ticketAuto.js");
const { setTicketClassifier } = await import("../src/interactions/ticketAuto.js");

const send = vi.fn(async () => ({}));
const channel = { id: "c1", isTextBased: () => true, send };
const roles = new Map([["r-hr", { id: "r-hr", name: "HR" }], ["r-mgr", { id: "r-mgr", name: "Manager", members: new Map() }]]);
const guild = {
  id: "g1",
  roles: { cache: { find: (f: (r: unknown) => boolean) => [...roles.values()].find(f) } },
  members: { fetch: vi.fn(async (id: string) => ({ id })) },
  channels: { cache: { get: () => channel, find: () => undefined }, fetch: vi.fn(async () => channel) },
} as never;
const said = () => send.mock.calls.map((c) => (c[0] as { content: string }).content);
const lastSaid = () => said().at(-1) ?? "";
const state = () => JSON.parse(settings.get("ticketAuto:7")!);
const ASHA = "200000000000000001";

beforeEach(() => {
  process.env.TICKET_AUTO = "true";
  process.env.TICKET_APPROVAL = "off"; // the approval gate has its own tests (ticketApproval.test.ts)
  settings.clear();
  send.mockClear(); approvalsSend.mockClear(); resolveInactive.mockReset(); reportInactive.mockClear();
  teamOn = true;
  setTicketClassifier({ classify: () => ({ intent: { id: "inactive_member" }, also: [] }) } as never);
});
afterEach(() => { delete process.env.TICKET_AUTO; setTicketClassifier(undefined); });

describe("inactive member tickets", () => {
  it("off: left with staff exactly as before", async () => {
    teamOn = false;
    expect(await startTicketAuto(guild, 7, { subject: "Inactive members", details: "Asha Rao is not working on tasks" })).toMatchObject({ kind: null, step: "none" });
    expect(send).not.toHaveBeenCalled();
    expect(resolveInactive).not.toHaveBeenCalled();
  });

  it("shows name / Discord id / masked email, warns only after 'yes', and only the confirmed ids", async () => {
    resolveInactive.mockResolvedValue({ members: [{ memberDiscordId: ASHA, userId: 20, name: "Asha Rao", email: "as***@gmail.com", allowed: true }], unknownIds: [] });
    await startTicketAuto(guild, 7, { subject: "Inactive members", details: "Asha Rao is not working on tasks" });
    expect(lastSaid()).toContain("**Asha Rao**");
    expect(lastSaid()).toContain(`ID ${ASHA}`);
    expect(lastSaid()).toContain("as***@gmail.com");
    expect(state()).toMatchObject({ kind: "inactive", step: "inactive_confirm", memberIds: [ASHA] });
    expect(reportInactive).not.toHaveBeenCalled();
    await handleTicketReply(guild, 7, "yes");
    expect(reportInactive).toHaveBeenCalledWith(expect.objectContaining({ memberIds: [ASHA], confirmed: true, reporterId: "u1" }));
    expect(lastSaid()).toContain("formal warning");
    expect(state()).toMatchObject({ step: "done" });
  });

  it("nobody matched: asks for full name, Discord profile ID and email; a correction re-checks; 3 misses → HR", async () => {
    resolveInactive.mockResolvedValue({ members: [], unknownIds: [] });
    await startTicketAuto(guild, 7, { subject: "Inactive members", details: "some people in my team are not working" });
    expect(lastSaid()).toContain("Discord profile ID");
    expect(state()).toMatchObject({ step: "inactive_ask", rounds: 1 });
    await handleTicketReply(guild, 7, "Ravi K");
    expect(state()).toMatchObject({ step: "inactive_ask", rounds: 2 });
    await handleTicketReply(guild, 7, "Ravi Kumar");
    expect(state()).toMatchObject({ step: "hr" });
    expect(lastSaid()).toContain("HR will look at it");
    expect(reportInactive).not.toHaveBeenCalled();
  });

  it("a correction is looked up on its own (the wrong first name is dropped); the reason stays the first message", async () => {
    resolveInactive.mockResolvedValue({ members: [{ memberDiscordId: ASHA, userId: 20, name: "Asha Rao", email: null, allowed: true }], unknownIds: [] });
    await startTicketAuto(guild, 7, { subject: "Inactive", details: "Asha is not working on tasks" });
    await handleTicketReply(guild, 7, "No, I mean Asha Kumari asha.k@gmail.com");
    expect(resolveInactive).toHaveBeenCalledTimes(2);
    const second = (resolveInactive.mock.calls[1]![0] as { text: string }).text;
    expect(second).toBe("No, I mean Asha Kumari asha.k@gmail.com");
    expect(reportInactive).not.toHaveBeenCalled();
    await handleTicketReply(guild, 7, "yes");
    expect((reportInactive.mock.calls[0]![0] as { text: string }).text).toBe("x\nAsha is not working on tasks"); // the stored ticket subject + the first message
  });

  it("'yes, except Ravi' is not a yes: asks again, nobody warned", async () => {
    resolveInactive.mockResolvedValue({ members: [{ memberDiscordId: ASHA, userId: 20, name: "Asha Rao", email: null, allowed: true }], unknownIds: [] });
    await startTicketAuto(guild, 7, { subject: "Inactive", details: "Asha and Ravi are not working" });
    await handleTicketReply(guild, 7, "yes, except Ravi");
    expect(reportInactive).not.toHaveBeenCalled();
    expect(resolveInactive).toHaveBeenCalledTimes(2);
  });

  it("a prior acknowledgement is flagged: confirming ends the internship", async () => {
    resolveInactive.mockResolvedValue({ members: [{ memberDiscordId: ASHA, userId: 20, name: "Asha Rao", email: null, allowed: true, priorAcknowledged: true }], unknownIds: [] });
    await startTicketAuto(guild, 7, { subject: "Inactive", details: "Asha Rao again not working" });
    expect(lastSaid()).toContain("ends their internship");
  });

  it("no Discord link: listed, and passed to HR after the confirmation", async () => {
    resolveInactive.mockResolvedValue({ members: [
      { memberDiscordId: ASHA, userId: 20, name: "Asha Rao", email: null, allowed: true },
      { memberDiscordId: null, userId: 21, name: "Ravi Kumar", email: null, allowed: true },
    ], unknownIds: [] });
    await startTicketAuto(guild, 7, { subject: "Inactive", details: "Asha Rao and Ravi Kumar not working" });
    await handleTicketReply(guild, 7, "yes");
    expect(lastSaid()).toContain("HR will handle: Ravi Kumar");
    expect(lastSaid()).toContain("<@&r-hr>");
    expect(state()).toMatchObject({ step: "hr" });
  });

  it("the opener leads no team: left with staff, nothing said", async () => {
    resolveInactive.mockResolvedValue({ members: [], unknownIds: [], notLead: true });
    expect(await startTicketAuto(guild, 7, { subject: "Inactive", details: "my teammates are not working" })).toMatchObject({ kind: null, step: "none" });
    expect(send).not.toHaveBeenCalled();
  });

  it("off: an empty inactive ticket gets the usual 'tell me more', not the inactive flow", async () => {
    teamOn = false;
    await startTicketAuto(guild, 7, { subject: "Inactive members", details: "" });
    expect(state()).toMatchObject({ step: "asked_details" });
  });

  it("EMS not answering → HR", async () => {
    resolveInactive.mockResolvedValue(null);
    await startTicketAuto(guild, 7, { subject: "Inactive", details: "Asha Rao is not working on tasks" });
    expect(state()).toMatchObject({ step: "hr" });
  });

  it("confirmsList: a plain yes, not a yes that adds someone", () => {
    expect(confirmsList("yes")).toBe(true);
    expect(confirmsList("Yes, correct")).toBe(true);
    expect(confirmsList(`yes and also <@${ASHA}>`)).toBe(false);
    expect(confirmsList("yes, also a@b.co")).toBe(false);
    expect(confirmsList("Asha is over there")).toBe(false);
    expect(confirmsList("yes, except Ravi")).toBe(false);
    expect(confirmsList("Yes, correct.")).toBe(true);
  });
});
