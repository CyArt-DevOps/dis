import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Flowchart 2026-12-13 (TICKET_RAG): a ticket no flow answers → answered from the knowledge base, or passed to the Manager.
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

const handleTicket = vi.fn(async (_: unknown, __: unknown) => ({}) as Record<string, unknown>);
vi.mock("../src/ai/ticketAgent.js", async (orig) => ({ ...(await orig<typeof import("../src/ai/ticketAgent.js")>()), handleTicket }));

const { startTicketAuto, setTicketClassifier, setTicketKnowledgeBase } = await import("../src/interactions/ticketAuto.js");
const send = vi.fn(async () => ({}));
const channel = { id: "c1", isTextBased: () => true, send };
const roles = new Map([["r-hr", { id: "r-hr", name: "HR" }], ["r-mgr", { id: "r-mgr", name: "Manager", members: new Map() }]]);
const guild = {
  id: "g1",
  roles: { cache: { find: (f: (r: unknown) => boolean) => [...roles.values()].find(f) } },
  members: { fetch: vi.fn(async (id: string) => ({ id })) },
  channels: { cache: { get: () => channel, find: () => undefined }, fetch: vi.fn(async () => channel) },
} as never;
const lastSaid = () => (send.mock.calls.at(-1)?.[0] as { content: string } | undefined)?.content ?? "";

beforeEach(() => {
  process.env.TICKET_AUTO = "true";
  process.env.TICKET_APPROVAL = "off"; // the approval gate has its own tests (ticketApproval.test.ts)
  process.env.TICKET_RAG = "true";
  settings.clear(); send.mockClear(); handleTicket.mockReset();
  setTicketClassifier({ classify: () => ({ intent: { id: "repo_access" }, also: [] }) } as never);
  setTicketKnowledgeBase({} as never);
});
afterEach(() => { delete process.env.TICKET_AUTO; delete process.env.TICKET_RAG; setTicketClassifier(undefined); setTicketKnowledgeBase(undefined); });

describe("RAG answer / Manager escalation", () => {
  it("answerable → the grounded answer, nobody pinged", async () => {
    handleTicket.mockResolvedValue({ category: "general", action: "answer", reply: "Working hours are 11:30 to 17:30.", note: "grounded in faq#2" });
    expect(await startTicketAuto(guild, 7, { subject: "Working hours", details: "what are the working hours for interns" })).toMatchObject({ step: "done" });
    expect(lastSaid()).toContain("Working hours are 11:30");
    expect(lastSaid()).not.toContain("<@&");
  });
  it("not answerable → passed to the Manager", async () => {
    handleTicket.mockResolvedValue({ category: "general", action: "escalate", escalateTo: "manager", reply: "I've passed this on.", note: "no knowledge-base hits" });
    expect(await startTicketAuto(guild, 7, { subject: "Question", details: "something nobody wrote down anywhere" })).toMatchObject({ step: "hr" });
    expect(lastSaid()).toContain("<@&r-mgr>");
  });
  it("another topic (leave …) → stays with staff, as before", async () => {
    handleTicket.mockResolvedValue({ category: "leave", action: "redirect", reply: "x", note: "x" });
    expect(await startTicketAuto(guild, 7, { subject: "Leave", details: "I need leave tomorrow for a function" })).toMatchObject({ kind: null, step: "none" });
    expect(send).not.toHaveBeenCalled();
  });
  it("off → nothing, as before", async () => {
    delete process.env.TICKET_RAG;
    await startTicketAuto(guild, 7, { subject: "Question", details: "what are the working hours for interns" });
    expect(handleTicket).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
