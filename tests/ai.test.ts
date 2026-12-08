import { describe, expect, it } from "vitest";
import { NoLlm, extractJson, type LlmProvider, type LlmRequest, type LlmResult } from "../src/ai/llm.js";
import { Bm25, KnowledgeBase, chunkMarkdown, rrf, tokenize } from "../src/ai/rag.js";
import { classifyByRules, handleTicket, TEMPLATES } from "../src/ai/ticketAgent.js";
import { decideLeave, istDate, noticeDays, usedThisMonth, workingDays, type LeaveInput } from "../src/ai/leaveDecider.js";

/** Scripted provider: returns queued objects in order, recording requests. */
class FakeLlm implements LlmProvider {
  readonly name = "fake";
  calls: LlmRequest<unknown>[] = [];
  constructor(private queue: unknown[]) {}
  async complete<T>(req: LlmRequest<T>): Promise<LlmResult<T>> {
    this.calls.push(req as LlmRequest<unknown>);
    const next = this.queue.shift();
    if (next instanceof Error) throw next;
    const data = req.schema ? (req.schema.parse(next) as T) : null;
    return { text: JSON.stringify(next), data, model: "fake", provider: "fake" };
  }
}

const KB_MD = `# Working hours
Working window is 11:30 AM to 5:30 PM IST, Monday to Friday.
Join your voice channel by 2:00 PM.

# Holidays
Holidays are announced in the announcements channel.`;
const kb = new KnowledgeBase(chunkMarkdown("policy/hours.md", KB_MD));

describe("llm helpers", () => {
  it("extractJson handles fenced and bare JSON", () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('text {"b":2} tail')).toEqual({ b: 2 });
  });
});

describe("rag", () => {
  it("tokenizes without stopwords", () => {
    expect(tokenize("What are the working hours?")).not.toContain("the");
  });
  it("bm25 finds the relevant chunk", () => {
    const hits = new Bm25(kb.chunks).search("what time is the working window", 2);
    expect(hits[0]!.title).toMatch(/Working hours/);
  });
  it("rrf merges rankings", () => {
    const [a, b] = kb.chunks;
    const out = rrf([[{ ...a!, score: 1 }], [{ ...b!, score: 1 }, { ...a!, score: 0.5 }]], 60, 2);
    expect(out[0]!.id).toBe(a!.id);
  });
});

describe("ticket rules", () => {
  const t = (subject: string, ...messages: string[]) => ({ subject, messages });
  it.each([
    ["Unable to login EMS", "ems_access"],
    ["Completion certificate", "certificate"],
    ["Refund of deposit", "refund"],
    ["Need NOC for college", "documents"],
    ["I want to discontinue", "discontinuation"],
    ["Harassment by a member", "sensitive"],
    ["Leave for tomorrow", "leave"],
    ["What are the timings", "general"],
    ["Unable to run /link", "ems_access"],
    ["Need some documents", "documents"],
    ["Request for Reconsideration of Internship Termination", "discontinuation"],
    ["Request to Remove a Member from the Team.", "team"],
    ["Pending Project Allocation", "project"],
    ["Rude behaviour", "sensitive"],
  ])("%s → %s", (subject, cat) => expect(classifyByRules(t(subject))).toBe(cat));
});

describe("handleTicket", () => {
  it("sensitive tickets bypass the model", async () => {
    const llm = new FakeLlm([]);
    const d = await handleTicket({ subject: "POSH complaint", messages: [] }, { kb, llm });
    expect(d).toMatchObject({ category: "sensitive", escalateTo: "exception", via: "rules" });
    expect(llm.calls).toHaveLength(0);
  });
  it("no LLM: rules + template", async () => {
    const d = await handleTicket({ subject: "EMS password not working", messages: [] }, { kb, llm: new NoLlm() });
    expect(d).toMatchObject({ category: "ems_access", action: "redirect", reply: TEMPLATES.ems_access });
  });
  it("EMS follow-up after self-service failed → Manager", async () => {
    const d = await handleTicket({ subject: "EMS login", messages: ["help", "tried /reset-password, still error"] }, { kb, llm: new NoLlm() });
    expect(d).toMatchObject({ action: "escalate", escalateTo: "manager" });
  });
  it("certificate asks the questionnaire first", async () => {
    const d = await handleTicket({ subject: "Completion certificate", messages: [] }, { kb, llm: new NoLlm() });
    expect(d.action).toBe("questionnaire");
    expect(d.reply).toMatch(/handover/);
  });
  it("leave via ticket with a wedding → exception", async () => {
    const d = await handleTicket({ subject: "Leave", messages: ["my sister's wedding next week"] }, { kb, llm: new NoLlm() });
    expect(d).toMatchObject({ category: "leave", escalateTo: "exception" });
  });
  it("general answer with valid citation", async () => {
    const id = kb.chunks[0]!.id;
    const llm = new FakeLlm([
      { category: "general", reason: "hours" },
      { answerable: true, reply: "11:30 to 5:30 IST.", citations: [id] },
    ]);
    const d = await handleTicket({ subject: "Working hours?", messages: ["what is the working window"] }, { kb, llm });
    expect(d).toMatchObject({ action: "answer", citations: [id], via: "llm" });
  });
  it("general answer with invented citation escalates", async () => {
    const llm = new FakeLlm([
      { category: "general", reason: "x" },
      { answerable: true, reply: "Yes.", citations: ["made-up#9"] },
    ]);
    const d = await handleTicket({ subject: "working window", messages: [] }, { kb, llm });
    expect(d).toMatchObject({ action: "escalate", reply: TEMPLATES.cannot_confirm });
  });
  it("triage error falls back to rules", async () => {
    const llm = new FakeLlm([new Error("boom")]);
    const d = await handleTicket({ subject: "Refund", messages: [] }, { kb, llm });
    expect(d).toMatchObject({ category: "refund", via: "rules" });
  });
});

// IST helpers: 2026-12-07 is a Monday.
const at = (ymd: string, hh = "06:00") => new Date(`${ymd}T${hh}:00Z`);
const leave = (o: Partial<LeaveInput>): LeaveInput => ({
  id: 1, type: "casual", startAt: at("2026-12-09"), endAt: at("2026-12-09", "12:00"), reason: "bank work", createdAt: at("2026-12-07"), ...o,
});
const fits = { fits: true, familyEvent: false, suggestedType: "casual", explanation: "ok" };

describe("leave date helpers", () => {
  it("istDate shifts late UTC into next IST day", () => expect(istDate(new Date("2026-12-07T20:00:00Z"))).toBe("2026-12-08"));
  it("workingDays skips weekends", () => expect(workingDays(at("2026-12-11"), at("2026-12-14"))).toEqual(["2026-12-11", "2026-12-14"]));
  it("noticeDays", () => expect(noticeDays(at("2026-12-07"), at("2026-12-09"))).toBe(2));
  it("usedThisMonth counts approved same type same month", () => {
    const prior = [
      { type: "casual", startAt: at("2026-12-02"), status: "approved" },
      { type: "casual", startAt: at("2026-11-30"), status: "approved" },
      { type: "casual", startAt: at("2026-12-03"), status: "rejected" },
    ];
    expect(usedThisMonth("casual", at("2026-12-20"), prior)).toBe(1);
  });
});

describe("decideLeave", () => {
  it("first casual in month with notice → approve", async () => {
    const d = await decideLeave(leave({}), [], { llm: new FakeLlm([fits]) });
    expect(d.outcome).toBe("approve");
    expect(d.reasonChecked).toBe(true);
  });
  it("second casual in month → reject without model", async () => {
    const llm = new FakeLlm([]);
    const d = await decideLeave(leave({}), [{ type: "casual", startAt: at("2026-12-01"), status: "approved" }], { llm });
    expect(d.outcome).toBe("reject");
    expect(llm.calls).toHaveLength(0);
  });
  it("same-day casual → reject", async () => {
    const d = await decideLeave(leave({ createdAt: at("2026-12-09", "04:00") }), [], { llm: new NoLlm() });
    expect(d.outcome).toBe("reject");
  });
  it("casual blackout → reject", async () => {
    const d = await decideLeave(leave({}), [], { llm: new NoLlm(), policy: { casualBlackouts: [{ from: "2026-12-01", to: "2026-12-15" }], sickCertificateAlways: [], maxDocumentAttempts: 2 } });
    expect(d.outcome).toBe("reject");
  });
  it("family event → exception", async () => {
    const d = await decideLeave(leave({ reason: "cousin's wedding" }), [], { llm: new NoLlm() });
    expect(d.outcome).toBe("exception");
  });
  it("reason that doesn't fit → reject with suggested type", async () => {
    const llm = new FakeLlm([{ fits: false, familyEvent: false, suggestedType: "sick", explanation: "Fever is a sick-leave reason." }]);
    const d = await decideLeave(leave({ reason: "fever" }), [], { llm });
    expect(d.outcome).toBe("reject");
    expect(d.message).toMatch(/sick leave/);
  });
  it("1-day sick → approve, 2-day sick without doc → ask", async () => {
    const one = await decideLeave(leave({ type: "sick", reason: "fever" }), [], { llm: new FakeLlm([fits]) });
    expect(one.outcome).toBe("approve");
    const two = await decideLeave(leave({ type: "sick", reason: "fever", endAt: at("2026-12-10") }), [], { llm: new FakeLlm([fits]) });
    expect(two.outcome).toBe("ask_document");
  });
  it("valid certificate → approve; missing reg no → ask re-upload; exhausted → reject", async () => {
    const doc = { mediaType: "image/png", base64: "AAAA" };
    const cert = { isMedicalCertificate: true, patientName: "A", nameMatches: "yes", coversFrom: "2026-12-09", coversTo: "2026-12-10", doctorOrClinic: "City Clinic", registrationNumber: "MH123", legible: true };
    const base = leave({ type: "sick", reason: "fever", endAt: at("2026-12-10"), document: doc });
    expect((await decideLeave(base, [], { llm: new FakeLlm([fits, cert]) })).outcome).toBe("approve");
    const noReg = { ...cert, registrationNumber: "" };
    expect((await decideLeave(base, [], { llm: new FakeLlm([fits, noReg]) })).outcome).toBe("ask_document");
    expect((await decideLeave({ ...base, documentAttempts: 2 }, [], { llm: new FakeLlm([fits, noReg]) })).outcome).toBe("reject");
  });
  it("certificate without a model → exception", async () => {
    const d = await decideLeave(leave({ type: "sick", endAt: at("2026-12-10"), document: { mediaType: "image/png", base64: "A" } }), [], { llm: new NoLlm() });
    expect(d.outcome).toBe("exception");
  });
  it("exam: late → exception; timetable → only exam days", async () => {
    const late = await decideLeave(leave({ type: "exam", createdAt: at("2026-12-08") }), [], { llm: new NoLlm() });
    expect(late.outcome).toBe("exception");
    const tt = { isExamTimetable: true, examDates: ["2026-12-14", "2026-12-16"], legible: true };
    const d = await decideLeave(
      leave({ type: "exam", reason: "semester exams", startAt: at("2026-12-14"), endAt: at("2026-12-17"), createdAt: at("2026-12-07"), document: { mediaType: "image/png", base64: "A" } }),
      [],
      { llm: new FakeLlm([{ ...fits, suggestedType: "exam" }, tt]) }
    );
    expect(d.outcome).toBe("approve");
    expect(d.approvedDays).toEqual(["2026-12-14", "2026-12-16"]);
  });
  it("multi-day casual → exception", async () => {
    const d = await decideLeave(leave({ endAt: at("2026-12-10") }), [], { llm: new NoLlm() });
    expect(d.outcome).toBe("exception");
  });
});
