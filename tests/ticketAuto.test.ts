import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// TICKET_AUTO: the bot answers completion / refund / account / handover tickets; staff take over at any time.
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

const { startTicketAuto, handleTicketReply, onTicketChannelMessage, readTicketState } = await import("../src/interactions/ticketAuto.js");

const send = vi.fn(async () => ({}));
const officeSend = vi.fn(async () => ({}));
const managerDm = vi.fn(async () => ({}));
const channel = { id: "c1", isTextBased: () => true, send };
const office = { type: 0, name: "manager-office", send: officeSend };
const roles = new Map([
  ["r-hr", { id: "r-hr", name: "HR" }],
  ["r-mgr", { id: "r-mgr", name: "Manager", members: new Map([["m1", { user: { bot: false }, send: managerDm }]]) }],
]);
const opener = { id: "u1" };
const fetchMember = vi.fn(async (id: string) => (id === "u1" ? opener : { id, staff: id === "hr1" }) as unknown);
const guild = {
  id: "g1",
  roles: { cache: { find: (f: (r: unknown) => boolean) => [...roles.values()].find(f) } },
  members: { fetch: fetchMember },
  channels: { cache: { get: () => channel, find: (f: (c: unknown) => boolean) => [office].find(f) }, fetch: vi.fn(async () => channel) },
} as never;
const said = () => send.mock.calls.map((c) => (c[0] as { content: string }).content);
const lastSaid = () => said().at(-1) ?? "";
const state = () => JSON.parse(settings.get("ticketAuto:7")!);

beforeEach(() => {
  process.env.TICKET_AUTO = "true";
  delete process.env.EMS_LETTERHEAD_PAGE;
  settings.clear();
  ticket.status = "open";
  for (const f of [send, officeSend, managerDm, approvalsSend, assignRoles, ticketFindFirst]) f.mockClear();
  tenureFind.mockResolvedValue(null);
  memberFindUnique.mockResolvedValue(null);
  memberFindMany.mockResolvedValue([]);
  membership.mockReturnValue({});
  emsEmail.mockResolvedValue({ email: null, source: null });
});
afterEach(() => { delete process.env.TICKET_AUTO; });

describe("switch", () => {
  it("does nothing unless TICKET_AUTO=true", async () => {
    delete process.env.TICKET_AUTO;
    expect(await startTicketAuto(guild, 7, { subject: "Refund", details: "deposit" })).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
  it("tickets of other kinds get no answer, only a marker so they are not tried again", async () => {
    expect(await startTicketAuto(guild, 7, { subject: "GitHub repo link", details: "no access" })).toMatchObject({ kind: null, step: "none" });
    expect(send).not.toHaveBeenCalled();
    expect(await startTicketAuto(guild, 7, { subject: "GitHub repo link", details: "" })).toBeNull();
  });
});

describe("refund", () => {
  it("passes to the Manager and HR: roles pinged in the ticket, one line in #leave-approvals", async () => {
    await startTicketAuto(guild, 7, { subject: "Security deposit refund", details: "not received" });
    expect(lastSaid()).toContain("passed this to the Manager and HR");
    expect(lastSaid()).toContain("<@&r-mgr> <@&r-hr>");
    expect(send.mock.calls[0]![0]).toMatchObject({ allowedMentions: { roles: ["r-mgr", "r-hr"] } });
    expect(approvalsSend).toHaveBeenCalledTimes(1);
    expect((approvalsSend.mock.calls[0]![0] as { content: string }).content).toContain("Deposit refund question");
    expect(state()).toMatchObject({ kind: "refund", step: "done" });
  });
});

describe("letting the pinged roles in", () => {
  it("adds view access for a role the ticket type does not include, and skips one that can already see it", async () => {
    const edit = vi.fn(async () => ({}));
    const can = new Set(["r-mgr"]);
    Object.assign(channel, { permissionOverwrites: { edit }, permissionsFor: (id: string) => ({ has: () => can.has(id) }) });
    try {
      await startTicketAuto(guild, 7, { subject: "Security deposit refund", details: "" });
      expect(edit).toHaveBeenCalledTimes(1);
      expect(edit).toHaveBeenCalledWith("r-hr", { ViewChannel: true, SendMessages: true, ReadMessageHistory: true }, expect.anything());
    } finally {
      delete (channel as Record<string, unknown>).permissionOverwrites;
      delete (channel as Record<string, unknown>).permissionsFor;
    }
  });
});

describe("completion", () => {
  it("still working: the letter comes after the handover; letterhead in EMS meanwhile; 'yes' → Manager", async () => {
    await startTicketAuto(guild, 7, { subject: "Internship completion certificate", details: "need it for college" });
    expect(lastSaid()).toContain("handed over your project");
    expect(lastSaid()).toContain("EMS → Documents → Letter Head");
    expect(approvalsSend).not.toHaveBeenCalled();
    await handleTicketReply(guild, 7, "Yes, I handed it over last week");
    expect(lastSaid()).toContain("passed your completion letter request to the Manager");
    expect(lastSaid()).toContain("<@&r-mgr>");
    expect(approvalsSend).toHaveBeenCalledTimes(1);
    expect(state().step).toBe("done");
  });
  it("'not yet' → the letterhead route, nobody pinged; the page name can be configured", async () => {
    process.env.EMS_LETTERHEAD_PAGE = "EMS → My Letters";
    await startTicketAuto(guild, 7, { subject: "LOR", details: "please" });
    await handleTicketReply(guild, 7, "not yet, still working");
    expect(lastSaid()).toContain("EMS → My Letters");
    expect(lastSaid()).not.toContain("<@&");
  });
  it("handover done on the Tenure Completed form → straight to the Manager (and HR for a refund too)", async () => {
    tenureFind.mockResolvedValue({ handoverDone: true, handoverDate: "2026-12-01" });
    await startTicketAuto(guild, 7, { subject: "Completion Certificate and Security Deposit Refund", details: "" });
    expect(lastSaid()).toContain("handover is done");
    expect(lastSaid()).toContain("<@&r-mgr> <@&r-hr>");
    expect(state()).toMatchObject({ step: "done", alsoRefund: true });
  });
});

describe("handover meeting", () => {
  it("asks the day, then the user's sentence and the Manager is told in #manager-office and by DM", async () => {
    membership.mockReturnValue({ project: { name: "Op Sour" } });
    await startTicketAuto(guild, 7, { subject: "Project handover meeting", details: "" });
    expect(lastSaid()).toContain("Which day would you prefer");
    await handleTicketReply(guild, 7, "Thursday 4 pm");
    expect(lastSaid()).toContain("I'll share this with the Manager; according to their schedule they will send you a confirmation.");
    const note = (officeSend.mock.calls[0]![0] as { content: string }).content;
    expect(note).toContain("<@&r-mgr>");
    expect(note).toContain("Op Sour");
    expect(note).toContain("Thursday 4 pm");
    expect(managerDm).toHaveBeenCalledTimes(1);
  });
  it("no day named → asks once more, then takes whatever comes", async () => {
    await startTicketAuto(guild, 7, { subject: "Handover meeting", details: "" });
    await handleTicketReply(guild, 7, "whenever is fine");
    expect(lastSaid()).toContain("Could you tell me the day");
    await handleTicketReply(guild, 7, "evening works");
    expect(lastSaid()).toContain("I'll share this with the Manager");
    expect(officeSend).toHaveBeenCalledTimes(1);
  });
});

describe("alt account", () => {
  const details = "Name: Asha Verma\nProject: Op Sour\nModule 2, Pod 3\nEmail: asha@example.com";

  it("asks for the four details, asks again for what is missing, then passes to HR", async () => {
    await startTicketAuto(guild, 7, { subject: "EMS login", details: "can't log in" });
    expect(lastSaid()).toContain("**Name:**");
    await handleTicketReply(guild, 7, "Asha Verma");
    expect(lastSaid()).toContain("I still need your project");
    await handleTicketReply(guild, 7, "sorry");
    expect(lastSaid()).toContain("passed your ticket to HR");
    expect(lastSaid()).toContain("<@&r-hr>");
    expect(state().step).toBe("hr");
  });
  it("project matches this account's record → updated through the normal assignment", async () => {
    membership.mockReturnValue({ project: { name: "Op Sour" }, moduleNum: 2, batch: "Batch 2026" });
    await startTicketAuto(guild, 7, { subject: "/link", details: "" });
    await handleTicketReply(guild, 7, details);
    expect(assignRoles).toHaveBeenCalledWith(opener, { batch: "Batch 2026", projectKey: "op-sour", moduleNum: 2, podNum: 3 });
    expect(lastSaid()).toContain("I've updated this account: **Op Sour, Module 2, Pod 3**");
    expect(state().step).toBe("answered");
    // a later "still not working" → HR
    await handleTicketReply(guild, 7, "still not working");
    expect(lastSaid()).toContain("passed this to HR");
    expect(state().step).toBe("hr");
  });
  it("details split over two messages are read together", async () => {
    membership.mockReturnValue({ project: { name: "Op Sour" }, moduleNum: 2, podNum: 3 });
    await startTicketAuto(guild, 7, { subject: "Ems portal issue", details: "" });
    await handleTicketReply(guild, 7, "Name: Asha Verma\nProject: Op Sour");
    await handleTicketReply(guild, 7, "Module 2 Pod 3, asha@example.com");
    expect(lastSaid()).toContain("already correct");
    expect(assignRoles).not.toHaveBeenCalled();
  });
  it("project does not match → HR, nothing changed", async () => {
    memberFindUnique.mockResolvedValue({ project: "CyBreach", module: 1, pod: 1, batch: "Batch 2026" });
    await startTicketAuto(guild, 7, { subject: "EMS login", details: "" });
    await handleTicketReply(guild, 7, details);
    expect(assignRoles).not.toHaveBeenCalled();
    expect(lastSaid()).toContain("passed your ticket to HR");
    expect((approvalsSend.mock.calls.at(-1)![0] as { content: string }).content).toContain("project does not match");
  });
  it("another account with the same name counts only when EMS confirms the email", async () => {
    memberFindMany.mockResolvedValue([{ id: "main1", project: "Op Sour", module: 2, pod: 3, batch: "Batch 2025" }]);
    emsEmail.mockImplementation(async (id: string) => ({ email: id === "main1" ? "asha@example.com" : null, source: "roster" }));
    await startTicketAuto(guild, 7, { subject: "EMS login", details: "" });
    await handleTicketReply(guild, 7, details);
    expect(assignRoles).toHaveBeenCalledWith(opener, { batch: "Batch 2025", projectKey: "op-sour", moduleNum: 2, podNum: 3 });
  });
  it("EMS unreachable and only a same-name account → HR", async () => {
    memberFindMany.mockResolvedValue([{ id: "main1", project: "Op Sour", module: 2, pod: 3, batch: "Batch 2025" }]);
    emsEmail.mockResolvedValue({ email: null, source: null, emsUnavailable: true });
    await startTicketAuto(guild, 7, { subject: "EMS login", details: "" });
    await handleTicketReply(guild, 7, details);
    expect(assignRoles).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ step: "hr", note: "EMS could not confirm the email" });
  });
});

describe("messages in the ticket", () => {
  const msg = (author: string, content: string, extra: object = {}) =>
    ({ guild, channelId: "c1", channel: { name: "ticket-7" }, author: { id: author, bot: false }, content, member: null, ...extra }) as never;

  it("the opener's message continues the conversation", async () => {
    await startTicketAuto(guild, 7, { subject: "Project handover meeting", details: "" });
    await onTicketChannelMessage(msg("u1", "Monday"));
    expect(lastSaid()).toContain("I'll share this with the Manager");
  });
  it("a staff message makes the bot step aside; so does a claim", async () => {
    await startTicketAuto(guild, 7, { subject: "Project handover meeting", details: "" });
    await onTicketChannelMessage(msg("hr1", "I'll take this"));
    expect((await readTicketState(7))?.step).toBe("stopped");
    const before = send.mock.calls.length;
    await onTicketChannelMessage(msg("u1", "Monday"));
    expect(send.mock.calls.length).toBe(before);

    settings.clear();
    await startTicketAuto(guild, 7, { subject: "Project handover meeting", details: "" });
    ticket.status = "claimed";
    await onTicketChannelMessage(msg("u1", "Monday"));
    expect((await readTicketState(7))?.step).toBe("stopped");
  });
  it("ignores other channels and bots", async () => {
    await onTicketChannelMessage(msg("u1", "Monday", { channel: { name: "general" } }));
    await onTicketChannelMessage(msg("u1", "Monday", { author: { id: "u1", bot: true } }));
    expect(ticketFindFirst).not.toHaveBeenCalled();
  });
});
