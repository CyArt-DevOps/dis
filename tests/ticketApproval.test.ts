import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Approval gate (user 2026-12-21): replies in tickets of running projects wait for a Manager / HR click.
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
const emsPost = vi.fn(async (_path: string, _body: unknown) => ({ found: true, start_date: "2026-11-16" }) as unknown);
vi.mock("../src/services/emsClient.js", () => ({ emsPost }));

const { startTicketAuto, readTicketState, ticketDraftHandler, isNewProject, newProjects, draftText, startsAfterCutoff, newProjectsAfter, clearProjectStartCache } = await import("../src/interactions/ticketAuto.js");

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
  delete process.env.TICKET_APPROVAL;
  delete process.env.TICKET_NEW_PROJECTS;
  settings.clear();
  ticket.status = "open";
  for (const f of [send, officeSend, managerDm, approvalsSend, assignRoles, ticketFindFirst]) f.mockClear();
  tenureFind.mockResolvedValue(null);
  memberFindUnique.mockResolvedValue(null);
  membership.mockReturnValue({});
  emsPost.mockReset();
  emsPost.mockResolvedValue({ found: true, start_date: "2026-11-16" });
  clearProjectStartCache();
  delete process.env.TICKET_NEW_PROJECTS_AFTER;
});
afterEach(() => { delete process.env.TICKET_AUTO; delete process.env.TICKET_NEW_PROJECTS; });

type Sent = { content: string; components?: { toJSON(): { components: { custom_id: string }[] } }[] };
const draft = () => approvalsSend.mock.calls.map((c) => c[0] as unknown as Sent).find((x) => x.components?.length)!;
const ids = () => draft().components![0]!.toJSON().components.map((b) => b.custom_id);
function click(customId: string, userId: string) {
  const message = { content: draft().content, attachments: new Map(), edit: vi.fn(async () => ({})) };
  const i = {
    isButton: () => true, customId, guild, user: { id: userId }, message,
    reply: vi.fn(async () => ({})), deferUpdate: vi.fn(async () => ({})), followUp: vi.fn(async () => ({})),
  };
  return i;
}

describe("pure", () => {
  it("new projects are matched by key or name, case-insensitively; an empty list matches nothing", () => {
    expect(newProjects({ TICKET_NEW_PROJECTS: " Op Sour , vapt-2 ," })).toEqual(["op sour", "vapt-2"]);
    expect(isNewProject({ key: "op-sour", name: "Op Sour" }, ["op sour"])).toBe(true);
    expect(isNewProject({ key: "vapt-2", name: null }, ["vapt-2"])).toBe(true);
    expect(isNewProject({ key: "op-sour", name: "Op Sour" }, [])).toBe(false);
    expect(isNewProject(null, ["op sour"])).toBe(false);
  });
  it("the draft shows the reply word for word, the project and what happens on send", () => {
    const t = draftText({ ticketId: 7, subject: "Refund", openerId: "u1", channelId: "c1", project: "Op Sour", content: "Line one\nLine two", pingRoles: ["Manager"] });
    expect(t).toContain("Ticket #7");
    expect(t).toContain("> Line one\n> Line two");
    expect(t).toContain("Op Sour");
    expect(t).toContain("pinged in the ticket: Manager");
  });
});

describe("gate", () => {
  it("running project (none on record): nothing in the ticket, a draft with buttons for staff", async () => {
    const s = await startTicketAuto(guild, 7, { subject: "Security deposit refund", details: "My deposit has not been refunded after the internship" });
    expect(s).toMatchObject({ kind: "refund", step: "done" });
    expect(send).not.toHaveBeenCalled();
    expect(draft().content).toContain("Draft reply for Ticket #7");
    expect(draft().content).toContain("passed this to the Manager and HR");
    expect(ids()).toEqual([expect.stringMatching(/^ticketDraft:send:7-/), expect.stringMatching(/^ticketDraft:drop:7-/)]);
  });
  it("new project: answered in the ticket directly, no draft", async () => {
    process.env.TICKET_NEW_PROJECTS = "op-sour";
    membership.mockReturnValue({ project: { key: "op-sour", name: "Op Sour" } });
    await startTicketAuto(guild, 7, { subject: "Security deposit refund", details: "My deposit has not been refunded after the internship" });
    expect(send).toHaveBeenCalled();
    expect(approvalsSend.mock.calls.some((c) => (c[0] as unknown as Sent).components?.length)).toBe(false);
  });
  it("a project from the saved profile counts too", async () => {
    process.env.TICKET_NEW_PROJECTS = "Op Sour";
    memberFindUnique.mockResolvedValue({ project: "Op Sour" });
    await startTicketAuto(guild, 7, { subject: "Security deposit refund", details: "My deposit has not been refunded after the internship" });
    expect(send).toHaveBeenCalled();
  });
  it("TICKET_APPROVAL=off answers every ticket directly", async () => {
    process.env.TICKET_APPROVAL = "off";
    await startTicketAuto(guild, 7, { subject: "Security deposit refund", details: "My deposit has not been refunded after the internship" });
    expect(send).toHaveBeenCalled();
  });
});

describe("new projects by start date (user 2026-12-22: starts after 22/12/2026)", () => {
  const refund = { subject: "Security deposit refund", details: "My deposit has not been refunded after the internship" };
  it("pure: strictly after the cut-off; no date is never new; the cut-off can be set", () => {
    expect(newProjectsAfter({})).toBe("2026-12-22");
    expect(newProjectsAfter({ TICKET_NEW_PROJECTS_AFTER: "2027-01-01" })).toBe("2027-01-01");
    expect(newProjectsAfter({ TICKET_NEW_PROJECTS_AFTER: "soon" })).toBe("2026-12-22");
    expect(startsAfterCutoff("2026-12-23", "2026-12-22")).toBe(true);
    expect(startsAfterCutoff("2026-12-22", "2026-12-22")).toBe(false);
    expect(startsAfterCutoff(null, "2026-12-22")).toBe(false);
  });
  it("a project starting after the cut-off is answered directly", async () => {
    membership.mockReturnValue({ project: { key: "nova", name: "Nova" } });
    emsPost.mockResolvedValue({ found: true, start_date: "2026-12-28" });
    await startTicketAuto(guild, 7, refund);
    expect(emsPost).toHaveBeenCalledWith("/project/start", { key: "nova", name: "Nova" }, 4000);
    expect(send).toHaveBeenCalled();
  });
  it("a running project (started before) needs approval", async () => {
    membership.mockReturnValue({ project: { key: "op-sour", name: "Op Sour" } });
    await startTicketAuto(guild, 7, refund);
    expect(send).not.toHaveBeenCalled();
    expect(draft().content).toContain("Op Sour");
  });
  it("EMS down, project unknown in EMS, or no project: approval (fail closed)", async () => {
    membership.mockReturnValue({ project: { key: "nova", name: "Nova" } });
    emsPost.mockRejectedValue(new Error("down"));
    await startTicketAuto(guild, 7, refund);
    expect(send).not.toHaveBeenCalled();
    settings.clear(); clearProjectStartCache(); approvalsSend.mockClear();
    emsPost.mockResolvedValue({ found: false, start_date: null });
    await startTicketAuto(guild, 7, refund);
    expect(send).not.toHaveBeenCalled();
    settings.clear(); membership.mockReturnValue({}); emsPost.mockClear();
    await startTicketAuto(guild, 7, refund);
    expect(emsPost).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("buttons", () => {
  beforeEach(async () => {
    await startTicketAuto(guild, 7, { subject: "Security deposit refund", details: "My deposit has not been refunded after the internship" });
  });
  it("Approve by HR posts the exact draft in the ticket and closes the buttons", async () => {
    const i = click(ids()[0]!, "hr1");
    await ticketDraftHandler.handle(i as never);
    expect(send).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0]![0] as { content: string }).content).toContain("passed this to the Manager and HR");
    expect(i.message.edit).toHaveBeenCalledWith(expect.objectContaining({ components: [], content: expect.stringContaining("Approved and sent by <@hr1>") }));
    // a second click does nothing
    const again = click(ids()[0]!, "hr1");
    await ticketDraftHandler.handle(again as never);
    expect(send).toHaveBeenCalledTimes(1);
    expect(again.followUp).toHaveBeenCalled();
  });
  it("someone who is not staff cannot approve", async () => {
    const i = click(ids()[0]!, "u9");
    await ticketDraftHandler.handle(i as never);
    expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Only a Manager or HR") }));
    expect(send).not.toHaveBeenCalled();
  });
  it("Discard sends nothing and the bot steps aside", async () => {
    const i = click(ids()[1]!, "hr1");
    await ticketDraftHandler.handle(i as never);
    expect(send).not.toHaveBeenCalled();
    expect((await readTicketState(7))?.step).toBe("stopped");
  });
  it("a ticket closed before the click: not sent", async () => {
    ticket.status = "closed";
    const i = click(ids()[0]!, "hr1");
    await ticketDraftHandler.handle(i as never);
    expect(send).not.toHaveBeenCalled();
    expect(i.message.edit).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Not sent") }));
  });
});
