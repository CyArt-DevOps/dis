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
const requestLetterhead = vi.fn(async (_: unknown) => ({ result: "unavailable", message: "not set" }) as Record<string, unknown>);
vi.mock("../src/services/letterhead.js", () => ({ requestLetterhead }));
const requestCompletion = vi.fn(async (_: unknown) => ({ result: "not_complete", message: "x" }) as Record<string, unknown>);
vi.mock("../src/services/completion.js", () => ({ requestCompletion }));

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
  process.env.TICKET_APPROVAL = "off"; // the approval gate has its own tests (ticketApproval.test.ts)
  delete process.env.EMS_LETTERHEAD_PAGE;
  settings.clear();
  ticket.status = "open";
  for (const f of [send, officeSend, managerDm, approvalsSend, assignRoles, ticketFindFirst]) f.mockClear();
  tenureFind.mockResolvedValue(null);
  memberFindUnique.mockResolvedValue(null);
  memberFindMany.mockResolvedValue([]);
  membership.mockReturnValue({});
  emsEmail.mockResolvedValue({ email: null, source: null });
  requestLetterhead.mockReset();
  delete process.env.TICKET_LETTERHEAD;
  requestCompletion.mockReset();
  requestCompletion.mockResolvedValue({ result: "not_complete", message: "x" });
  delete process.env.TICKET_COMPLETION;
});
afterEach(() => { delete process.env.TICKET_AUTO; });

describe("switch", () => {
  it("does nothing unless TICKET_AUTO=true", async () => {
    delete process.env.TICKET_AUTO;
    expect(await startTicketAuto(guild, 7, { subject: "Refund", details: "deposit" })).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
  it("tickets of other kinds get no answer, only a marker so they are not tried again", async () => {
    expect(await startTicketAuto(guild, 7, { subject: "GitHub repo link", details: "I have not received the repository invite yet" })).toMatchObject({ kind: null, step: "none" });
    expect(send).not.toHaveBeenCalled();
    expect(await startTicketAuto(guild, 7, { subject: "GitHub repo link", details: "I have not received the repository invite yet" })).toBeNull();
  });
});

describe("no details", () => {
  it("asks for details first, then answers the reply like a new ticket", async () => {
    await startTicketAuto(guild, 7, { subject: "Internship", details: "" });
    expect(lastSaid()).toContain("Could you tell me a little more");
    expect(state()).toMatchObject({ kind: null, step: "asked_details" });
    await handleTicketReply(guild, 7, "My security deposit has not been refunded after the internship ended");
    expect(lastSaid()).toContain("passed this to the Manager and HR");
    expect(state()).toMatchObject({ kind: "refund", step: "done" });
  });
  it("'help' or '.' count as no details; a clear subject does not skip the question", async () => {
    await startTicketAuto(guild, 7, { subject: "Security deposit refund", details: "help" });
    expect(lastSaid()).toContain("Could you tell me a little more");
    expect(approvalsSend).not.toHaveBeenCalled();
  });
  it("handover and account tickets ask their own questions instead", async () => {
    await startTicketAuto(guild, 7, { subject: "Project handover meeting", details: "" });
    expect(lastSaid()).toContain("Which day would you prefer");
  });
  it("a reply that is still unclear stays with staff, with no second question", async () => {
    await startTicketAuto(guild, 7, { subject: "Query", details: "." });
    const n = send.mock.calls.length;
    await handleTicketReply(guild, 7, "I have a question about the team structure and roles");
    expect(send.mock.calls.length).toBe(n);
    expect(state().step).toBe("none");
  });
  it("the opener's reply through the channel works too (kind is not known yet)", async () => {
    await startTicketAuto(guild, 7, { subject: "Internship", details: "" });
    await onTicketChannelMessage({ guild, channelId: "c1", channel: { name: "ticket-7" }, author: { id: "u1", bot: false }, content: "When will I get my internship completion certificate?", member: null } as never);
    expect(lastSaid()).toContain("handed over your project");
  });
});

describe("refund", () => {
  it("passes to the Manager and HR: roles pinged in the ticket, one line in #leave-approvals", async () => {
    await startTicketAuto(guild, 7, { subject: "Security deposit refund", details: "my deposit has not come back after the internship" });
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
      await startTicketAuto(guild, 7, { subject: "Security deposit refund", details: "my deposit has not come back after the internship" });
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
    await startTicketAuto(guild, 7, { subject: "LOR", details: "I need a recommendation letter for my college" });
    await handleTicketReply(guild, 7, "not yet, still working");
    expect(lastSaid()).toContain("EMS → My Letters");
    expect(lastSaid()).not.toContain("<@&");
  });
  it("handover done on the Tenure Completed form → straight to the Manager (and HR for a refund too)", async () => {
    tenureFind.mockResolvedValue({ handoverDone: true, handoverDate: "2026-12-01" });
    await startTicketAuto(guild, 7, { subject: "Completion Certificate and Security Deposit Refund", details: "please share both, my internship is over" });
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

describe("completion with TICKET_LETTERHEAD: the bot makes the EMS Letter Head and posts it", () => {
  const PDF = Buffer.from("%PDF-1.3 test");
  const ok = { result: "ok", filename: "Letter Head - Ravi Kumar.pdf", pdf: PDF, values: { Weeks: "21" } };
  const sent = (i: number) => send.mock.calls[i]![0] as { content: string; files?: { attachment: Buffer; name: string }[] };
  beforeEach(() => { process.env.TICKET_LETTERHEAD = "true"; });

  it("EMS holds everything → PDF attached in the ticket at once; 'yes' later → Manager", async () => {
    requestLetterhead.mockResolvedValue(ok);
    await startTicketAuto(guild, 7, { subject: "Internship completion certificate", details: "need it for college" });
    expect(requestLetterhead).toHaveBeenCalledWith({ discordId: "u1", ticketRef: "7", reply: "" });
    const m = sent(0);
    expect(m.content).toContain("here is your **Letter Head**");
    expect(m.files).toEqual([{ attachment: PDF, name: "Letter Head - Ravi Kumar.pdf" }]);
    expect(m.content).not.toContain("<@&");
    expect(approvalsSend).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ kind: "completion", step: "asked", letterSent: true });
    await handleTicketReply(guild, 7, "yes, handed over yesterday");
    expect(lastSaid()).toContain("passed your completion letter request to the Manager");
  });

  it("'not yet' after the letter → points to the letter above, not to EMS", async () => {
    requestLetterhead.mockResolvedValue(ok);
    await startTicketAuto(guild, 7, { subject: "LOR", details: "I need a recommendation letter for my college" });
    await handleTicketReply(guild, 7, "not yet, still working");
    expect(lastSaid()).toContain("use the Letter Head above");
    expect(lastSaid()).not.toContain("EMS →");
  });

  it("EMS lacks gender and domain → asks; the reply goes back to EMS; then the PDF", async () => {
    requestLetterhead.mockResolvedValueOnce({ result: "needs", missing: ["gender", "domain"], domains: ["VAPT", "SOC"] }).mockResolvedValueOnce(ok);
    await startTicketAuto(guild, 7, { subject: "Internship certificate", details: "need a letter for my college" });
    expect(lastSaid()).toContain("**He**, **She** or **They**");
    expect(lastSaid()).toContain("**VAPT**, **SOC**");
    expect(state().step).toBe("letter_details");
    await onTicketChannelMessage({ guild, channelId: "c1", channel: { name: "ticket-7" }, author: { id: "u1", bot: false }, content: "She, VAPT", member: null } as never);
    expect(requestLetterhead).toHaveBeenLastCalledWith({ discordId: "u1", ticketRef: "7", reply: "She, VAPT" });
    expect(sent(send.mock.calls.length - 1).files?.[0]?.name).toBe("Letter Head - Ravi Kumar.pdf");
    expect(state()).toMatchObject({ step: "asked", letterSent: true });
  });

  it("asks once more with everything said so far, then HR", async () => {
    requestLetterhead.mockResolvedValue({ result: "needs", missing: ["domain"], domains: ["VAPT"] });
    await startTicketAuto(guild, 7, { subject: "Internship certificate", details: "need a letter for my college" });
    await handleTicketReply(guild, 7, "he");
    expect(lastSaid()).toContain("I still need");
    expect(state().step).toBe("letter_again");
    await handleTicketReply(guild, 7, "web stuff");
    expect(requestLetterhead).toHaveBeenLastCalledWith({ discordId: "u1", ticketRef: "7", reply: "he\nweb stuff" });
    expect(lastSaid()).toContain("passed your request to HR");
    expect(lastSaid()).toContain("<@&r-hr>");
    expect((approvalsSend.mock.calls[0]![0] as { content: string }).content).toContain("details still missing (domain)");
    expect(state().step).toBe("hr");
  });

  it("'yes, handed over' instead of the details → Manager, no letter made", async () => {
    requestLetterhead.mockResolvedValue({ result: "needs", missing: ["gender"], domains: [] });
    await startTicketAuto(guild, 7, { subject: "Internship certificate", details: "need a letter for my college" });
    await handleTicketReply(guild, 7, "Yes I have handed over my project");
    expect(requestLetterhead).toHaveBeenCalledTimes(1);
    expect(lastSaid()).toContain("passed your completion letter request to the Manager");
  });

  it("'No, I haven't handed over yet. She, VAPT' is the details, not a handover", async () => {
    requestLetterhead.mockResolvedValueOnce({ result: "needs", missing: ["gender", "domain"], domains: ["VAPT"] }).mockResolvedValueOnce(ok);
    await startTicketAuto(guild, 7, { subject: "Internship certificate", details: "need a letter for my college" });
    await handleTicketReply(guild, 7, "No, I haven't handed over yet. She, VAPT");
    expect(requestLetterhead).toHaveBeenCalledTimes(2);
    expect(said().join("\n")).not.toContain("passed your completion letter request to the Manager");
    expect(sent(send.mock.calls.length - 1).files).toHaveLength(1);
    expect(approvalsSend).not.toHaveBeenCalled();
  });

  it("the post fails in a refund ticket too → HR, not marked as sent", async () => {
    requestLetterhead.mockResolvedValue(ok);
    send.mockRejectedValueOnce(new Error("Missing Permissions"));
    await startTicketAuto(guild, 7, { subject: "Internship certificate and deposit refund", details: "I need a letter for college and my security deposit refund" });
    expect(approvalsSend.mock.calls.map((c) => (c[0] as { content: string }).content).join("\n")).toContain("could not be posted");
    expect(state()).toMatchObject({ step: "hr" });
    expect(state().letterSent).toBeUndefined();
  });

  it("EMS cannot make it (not current / down) → HR with the reason", async () => {
    requestLetterhead.mockResolvedValue({ result: "not_current", message: "the internship is not current in EMS" });
    await startTicketAuto(guild, 7, { subject: "Internship certificate", details: "need a letter for my college" });
    expect(lastSaid()).toContain("passed your request to HR");
    expect((approvalsSend.mock.calls[0]![0] as { content: string }).content).toContain("the internship is not current in EMS");
    expect(state()).toMatchObject({ step: "hr" });
  });

  it("a refund in the same ticket → Manager and HR pinged with the letter", async () => {
    requestLetterhead.mockResolvedValue(ok);
    await startTicketAuto(guild, 7, { subject: "Internship certificate and deposit refund", details: "I need a letter for college and my security deposit refund" });
    const m = sent(0);
    expect(m.files).toHaveLength(1);
    expect(m.content).toContain("deposit refund question has been passed");
    expect(m.content).toContain("<@&r-mgr> <@&r-hr>");
  });

  it("the post fails (e.g. no permission) → HR is told the letter is in EMS Logs", async () => {
    requestLetterhead.mockResolvedValue(ok);
    send.mockRejectedValueOnce(new Error("Missing Permissions"));
    await startTicketAuto(guild, 7, { subject: "Internship certificate", details: "need a letter for my college" });
    expect((approvalsSend.mock.calls[0]![0] as { content: string }).content).toContain("could not be posted");
    expect(state().step).toBe("hr");
  });

  it("handover done on the Tenure Completed form → completion letter path, no Letter Head", async () => {
    tenureFind.mockResolvedValue({ handoverDone: true, handoverDate: "2026-12-01" });
    await startTicketAuto(guild, 7, { subject: "Internship completion certificate", details: "my project is handed over" });
    expect(requestLetterhead).not.toHaveBeenCalled();
    expect(lastSaid()).toContain("handover is done");
  });
});

describe("completion with TICKET_COMPLETION: EMS releases the Completion Certificate after the handover (D6)", () => {
  const PDF = Buffer.from("%PDF-1.7 cert");
  const ok = { result: "ok", filename: "Completion Certificate - Ravi Kumar.pdf", pdf: PDF, reissued: false };
  const sent = (i: number) => send.mock.calls[i]![0] as { content: string; files?: { attachment: Buffer; name: string }[] };
  const lines = () => approvalsSend.mock.calls.map((c) => (c[0] as { content: string }).content).join("\n");
  beforeEach(() => { process.env.TICKET_COMPLETION = "true"; });

  it("switch off → EMS not asked for the certificate", async () => {
    delete process.env.TICKET_COMPLETION;
    await startTicketAuto(guild, 7, { subject: "Internship completion certificate", details: "need it for college" });
    expect(requestCompletion).not.toHaveBeenCalled();
    expect(lastSaid()).toContain("handed over your project");
  });

  it("released → PDF attached at once, nobody pinged, done; asked before the Tenure Completed form", async () => {
    requestCompletion.mockResolvedValue(ok);
    tenureFind.mockClear();
    tenureFind.mockResolvedValue({ handoverDone: true, handoverDate: "2026-12-01" });
    await startTicketAuto(guild, 7, { subject: "Internship completion certificate", details: "my project is handed over" });
    expect(requestCompletion).toHaveBeenCalledWith({ discordId: "u1", ticketRef: "7", reply: "" });
    const m = sent(0);
    expect(m.content).toContain("**Internship Completion Certificate**");
    expect(m.files).toEqual([{ attachment: PDF, name: "Completion Certificate - Ravi Kumar.pdf" }]);
    expect(m.content).not.toContain("<@&");
    expect(approvalsSend).not.toHaveBeenCalled();
    expect(tenureFind).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ kind: "completion", step: "done", certSent: true });
  });

  it("submission Incomplete → told about the 1-week extension and its date; nobody pinged", async () => {
    requestCompletion.mockResolvedValue({ result: "extension", projects: ["Op Sour"], until: "2026-12-20", message: "m" });
    await startTicketAuto(guild, 7, { subject: "Internship completion certificate", details: "handover done, please send" });
    expect(lastSaid()).toContain("1-week extension");
    expect(lastSaid()).toContain("2026-12-20");
    expect(lastSaid()).not.toContain("<@&");
    expect(state()).toMatchObject({ step: "done" });
  });

  it("present but submission not marked (extension on) → the Manager is asked to mark it", async () => {
    requestCompletion.mockResolvedValue({ result: "pending_mark", projects: ["Op Sour"], message: "m" });
    await startTicketAuto(guild, 7, { subject: "Internship completion certificate", details: "handover done, please send" });
    expect(lastSaid()).toContain("still has to mark your project submission");
    expect(lastSaid()).toContain("<@&r-mgr>");
    expect(state()).toMatchObject({ step: "done" });
  });

  it("refused after the extension → told so, the Manager informed", async () => {
    requestCompletion.mockResolvedValue({ result: "not_eligible", refused: true, projects: ["Op Sour"], message: "m" });
    await startTicketAuto(guild, 7, { subject: "Internship completion certificate", details: "handover done, please send" });
    expect(lastSaid()).toContain("decided not to give");
    expect(lastSaid()).toContain("<@&r-mgr>");
    expect(state()).toMatchObject({ step: "done" });
  });

  it("project complete, not marked present → not eligible, passed to the Manager and HR", async () => {
    requestCompletion.mockResolvedValue({ result: "not_eligible", projects: ["Op Sour"], message: "m" });
    await startTicketAuto(guild, 7, { subject: "Internship completion certificate", details: "handover done, please send" });
    expect(lastSaid()).toContain("not eligible");
    expect(lastSaid()).toContain("**Op Sour**");
    expect(lastSaid()).toContain("<@&r-mgr> <@&r-hr>");
    expect(lines()).toContain("not marked present in the Final Handover Meeting");
    expect(requestLetterhead).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ step: "hr" });
  });

  it("no Complete project → the Letter Head path, unchanged", async () => {
    process.env.TICKET_LETTERHEAD = "true";
    requestLetterhead.mockResolvedValue({ result: "ok", filename: "Letter Head - Ravi Kumar.pdf", pdf: Buffer.from("%PDF-1.3"), values: {} });
    await startTicketAuto(guild, 7, { subject: "Internship certificate", details: "need a letter for my college" });
    expect(requestCompletion).toHaveBeenCalledTimes(1);
    expect(sent(0).content).toContain("here is your **Letter Head**");
    expect(state()).toMatchObject({ step: "asked", letterSent: true });
  });

  it("EMS down → goes on as before (Letter Head switch off: the EMS page answer)", async () => {
    requestCompletion.mockResolvedValue({ result: "unavailable", message: "EMS could not be reached (timeout)" });
    await startTicketAuto(guild, 7, { subject: "Internship completion certificate", details: "need it for college" });
    expect(lastSaid()).toContain("handed over your project");
    expect(state().step).toBe("asked");
  });

  it("gender unknown → asks; the reply goes back to EMS; then the PDF", async () => {
    requestCompletion.mockResolvedValueOnce({ result: "needs", missing: ["gender"], domains: [] }).mockResolvedValueOnce(ok);
    await startTicketAuto(guild, 7, { subject: "Completion certificate", details: "my project handover is done, please send my completion certificate" });
    expect(lastSaid()).toContain("Completion Certificate** has been released");
    expect(lastSaid()).toContain("**He**, **She** or **They**");
    expect(state().step).toBe("cert_details");
    await onTicketChannelMessage({ guild, channelId: "c1", channel: { name: "ticket-7" }, author: { id: "u1", bot: false }, content: "She", member: null } as never);
    expect(requestCompletion).toHaveBeenLastCalledWith({ discordId: "u1", ticketRef: "7", reply: "She" });
    expect(sent(send.mock.calls.length - 1).files?.[0]?.name).toBe("Completion Certificate - Ravi Kumar.pdf");
    expect(state()).toMatchObject({ step: "done", certSent: true });
  });

  it("asks once more, then HR", async () => {
    requestCompletion.mockResolvedValue({ result: "needs", missing: ["domain"], domains: ["VAPT"] });
    await startTicketAuto(guild, 7, { subject: "Completion certificate", details: "my project handover is done, please send my completion certificate" });
    await handleTicketReply(guild, 7, "web stuff");
    expect(lastSaid()).toContain("I still need");
    expect(state().step).toBe("cert_again");
    await handleTicketReply(guild, 7, "security");
    expect(requestCompletion).toHaveBeenLastCalledWith({ discordId: "u1", ticketRef: "7", reply: "web stuff\nsecurity" });
    expect(lastSaid()).toContain("passed your request to HR");
    expect(lines()).toContain("details still missing (domain)");
    expect(state().step).toBe("hr");
  });

  it("CIN pool empty → HR with the reason", async () => {
    requestCompletion.mockResolvedValue({ result: "no_cin", message: "no CINs are left in the EMS pool (the Super Admin must add more)" });
    await startTicketAuto(guild, 7, { subject: "Completion certificate", details: "my project handover is done, please send my completion certificate" });
    expect(lastSaid()).toContain("passed your request to HR");
    expect(lines()).toContain("no CINs are left");
    expect(state().step).toBe("hr");
  });

  it("refund in the same ticket → Manager and HR pinged with the certificate", async () => {
    requestCompletion.mockResolvedValue(ok);
    await startTicketAuto(guild, 7, { subject: "Completion certificate and deposit refund", details: "I need my completion certificate and my security deposit refund" });
    const m = sent(0);
    expect(m.files).toHaveLength(1);
    expect(m.content).toContain("deposit refund question has been passed");
    expect(m.content).toContain("<@&r-mgr> <@&r-hr>");
  });

  it("post fails → HR told it is in EMS Logs, not marked sent", async () => {
    requestCompletion.mockResolvedValue(ok);
    send.mockRejectedValueOnce(new Error("Missing Permissions"));
    await startTicketAuto(guild, 7, { subject: "Completion certificate", details: "my project handover is done, please send my completion certificate" });
    expect(lines()).toContain("Completion Certificate was made in EMS");
    expect(state()).toMatchObject({ step: "hr" });
    expect(state().certSent).toBeUndefined();
  });

  it("'yes, handed over' later → EMS asked again; released now → PDF instead of the Manager", async () => {
    await startTicketAuto(guild, 7, { subject: "Internship completion certificate", details: "need it for college" });
    expect(state().step).toBe("asked");
    requestCompletion.mockResolvedValue(ok);
    await handleTicketReply(guild, 7, "yes");
    expect(requestCompletion).toHaveBeenCalledTimes(2);
    expect(sent(send.mock.calls.length - 1).files).toHaveLength(1);
    expect(said().join("\n")).not.toContain("passed your completion letter request to the Manager");
  });

  it("'yes, handed over' and still not complete in EMS → Manager, as before", async () => {
    await startTicketAuto(guild, 7, { subject: "Internship completion certificate", details: "need it for college" });
    await handleTicketReply(guild, 7, "yes");
    expect(lastSaid()).toContain("passed your completion letter request to the Manager");
    expect(state()).toMatchObject({ step: "done" });
  });
});
