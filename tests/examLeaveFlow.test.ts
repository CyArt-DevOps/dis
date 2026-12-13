import { describe, expect, it } from "vitest";
import { NoLlm } from "../src/ai/llm.js";
import { decideLeave, declineMessage, type LeaveInput } from "../src/ai/leaveDecider.js";
import { hasLetterhead, isGenericTimetable, matchSubjects, officialProof, parseSubjects, timetableRows } from "../src/ai/leaveDocRules.js";

// Exam leave as a conversation (user 2026-12-13): official timetable on letterhead; a common timetable asks
// for subjects; requested days that are not exam days → offer the exam days (Agree / Disagree); kind declines.
const at = (ymd: string, hh = "06:00") => new Date(`${ymd}T${hh}:00Z`);
const ocr = (text: string) => ({ text, lines: [], confidence: 0.97, chars: text.replace(/\s/g, "").length });
const reader = (text: string) => ({ async read() { return ocr(text); } });
const doc = { mediaType: "image/png", base64: "AAAA" };
const exam = (o: Partial<LeaveInput> = {}): LeaveInput => ({
  id: 9, type: "exam", startAt: at("2026-12-17", "00:00"), endAt: at("2026-12-17", "18:00"), reason: "university exam", createdAt: at("2026-12-10"), document: doc, ...o,
});
const run = (text: string, o: Partial<LeaveInput> = {}) => decideLeave(exam(o), [], { llm: new NoLlm(), ocr: reader(text) });

const OWN = "SAVITRIBAI PHULE PUNE UNIVERSITY\nB.E. (Computer) Sem VII Examination Time Table Nov-Dec 2026\nDate Day Time Subject\n15/12/2026 Tuesday 10:00-13:00 Machine Learning\n17/12/2026 Thursday 10:00-13:00 Cloud Computing\n19/12/2026 Saturday 14:00-17:00 Cyber Security";
const COMMON = "SAVITRIBAI PHULE PUNE UNIVERSITY\nB.E. Examination Time Table Nov-Dec 2026 (All Branches)\nDate Branch Subject\n15/12/2026 Computer Machine Learning\n15/12/2026 Mechanical Thermodynamics\n17/12/2026 Computer Cloud Computing\n17/12/2026 Civil Structural Analysis\n18/12/2026 Mechanical Heat Transfer\n21/12/2026 Computer Cyber Security";
const NO_HEAD = "Examination Time Table\nDate Day Subject\n15/12/2026 Tuesday Machine Learning\n17/12/2026 Thursday Cloud Computing";

describe("timetable reading", () => {
  it("letterhead = the institution named in the first lines", () => {
    expect(hasLetterhead(ocr(OWN))).toBe(true);
    expect(hasLetterhead(ocr(NO_HEAD))).toBe(false);
  });
  it("rows keep the subject; a common timetable is recognised; subjects match by name", () => {
    const rows = timetableRows(ocr(COMMON), 2026);
    expect(rows.find((r) => r.date === "2026-12-17" && /Cloud/.test(r.subject))).toBeTruthy();
    expect(isGenericTimetable(ocr(COMMON), rows)).toBe(true);
    expect(isGenericTimetable(ocr(OWN), timetableRows(ocr(OWN), 2026))).toBe(false);
    // a cropped multi-programme sheet: morning and evening papers, two batches, two semesters
    const shifts = "Date & Time 15-12-2026 16-12-2026\nMorning Shift CD307 Big Data\nEvening Shift CD301 Compiler";
    expect(isGenericTimetable(ocr(shifts), timetableRows(ocr(shifts), 2026))).toBe(true);
    expect(isGenericTimetable(ocr("Batch (2024-2028) 15-12-2026 A\nBatch (2025-2029) 16-12-2026 B"), [])).toBe(true);
    expect(isGenericTimetable(ocr("B.Tech I SEMESTER 23-12-2026 Maths\nB.Tech III SEMESTER 08-12-2026 Physics"), [])).toBe(true);
    expect(matchSubjects(rows, ["cloud computing", "Cyber Security"]).dates).toEqual(["2026-12-17", "2026-12-21"]);
    expect(parseSubjects("1. Machine Learning\n2) Cloud Computing, Cyber Security and Data Mining")).toEqual(["Machine Learning", "Cloud Computing", "Cyber Security", "Data Mining"]);
  });
});

describe("official copy (user 2026-12-13: letterhead, signature, portal or official email)", () => {
  it("accepts a cropped photo naming the university further down, a signed copy, a portal screenshot and an official email", () => {
    expect(officialProof(ocr("Date Subject\n15/12/2026 Machine Learning\n16/12/2026 Data Mining\n17/12/2026 Cloud Computing\n18/12/2026 Compilers\n21/12/2026 Networks\n22/12/2026 Security\nGautam Buddha University"))).toBe("institution");
    expect(officialProof(ocr("Exam Time Table\n15/12/2026 Machine Learning\n17/12/2026 Cloud Computing\nSd/-\nRegistrar"))).toBe("signature");
    expect(officialProof(ocr("1:56\nVIT Bhopal - VTOP\nvtop.vitbhopal.ac.in\nExam Schedule\n15-12-2026 CSE3001"))).toBe("portal");
    expect(officialProof(ocr("From: exams@abc.ac.in\nSubject: End term schedule\n15/12/2026 Machine Learning"))).toBe("portal");
    expect(officialProof(ocr("From: Exam Office\nTo: students\nSubject: Schedule\n15/12/2026 Machine Learning"))).toBe("email");
  });
  it("a bare table with none of these is still asked for again", () => {
    expect(officialProof(ocr(NO_HEAD))).toBeNull();
    expect(officialProof(ocr("Date : 23.11.2026\nExam Time Table\n15/12/2026 Machine Learning"))).toBeNull();
  });
});

describe("exam leave conversation", () => {
  it("no timetable → asks for the official one on letterhead", async () => {
    const d = await decideLeave(exam({ document: undefined }), [], { llm: new NoLlm() });
    expect(d.outcome).toBe("ask_document");
    expect(d.message).toMatch(/official exam timetable.*letterhead/);
  });
  it("own timetable with the requested exam day → approved", async () => {
    const d = await run(OWN);
    expect(d.outcome).toBe("approve");
    expect(d.approvedDays).toEqual(["2026-12-17"]);
  });
  it("no sign that it is official → asks for the official copy (letterhead, signed, portal or email)", async () => {
    const d = await run(NO_HEAD);
    expect(d.outcome).toBe("ask_document");
    expect(d.message).toMatch(/letterhead.*signed or stamped.*student portal.*official email/);
  });
  it("common timetable → asks for subjects and keeps the read; with subjects → their exam days", async () => {
    const ask = await run(COMMON);
    expect(ask.outcome).toBe("ask_subjects");
    expect(ask.documentText?.text).toContain("All Branches");
    const d = await decideLeave(exam({ document: undefined, documentText: ask.documentText, subjects: ["Cloud Computing"] }), [], { llm: new NoLlm() });
    expect(d.outcome).toBe("approve");
    expect(d.approvedDays).toEqual(["2026-12-17"]);
  });
  it("subjects not on the timetable → asks again, then passes to HR", async () => {
    const first = await decideLeave(exam({ document: undefined, documentText: ocr(COMMON), subjects: ["Quantum Poetry"] }), [], { llm: new NoLlm() });
    expect(first.outcome).toBe("ask_subjects");
    const last = await decideLeave(exam({ document: undefined, documentText: ocr(COMMON), subjects: ["Quantum Poetry"], documentAttempts: 2 }), [], { llm: new NoLlm() });
    expect(last.outcome).toBe("exception");
  });
  it("requested day is not an exam day → offers the exam days (Agree / Disagree)", async () => {
    const d = await run(OWN, { startAt: at("2026-12-16", "00:00"), endAt: at("2026-12-16", "18:00") });
    expect(d.outcome).toBe("offer_days");
    expect(d.offeredDays).toEqual(["2026-12-15", "2026-12-17"]);
    expect(d.message).toMatch(/We can give you exam leave for: 15 Dec 2026, 17 Dec 2026/);
    expect(d.message).toMatch(/\*\*Agree\*\*.*\*\*Disagree\*\*/);
  });
  it("the whole exam period requested → only its exam days, said plainly", async () => {
    const d = await run(OWN, { startAt: at("2026-12-14", "00:00"), endAt: at("2026-12-18", "18:00") });
    expect(d.outcome).toBe("approve");
    expect(d.approvedDays).toEqual(["2026-12-15", "2026-12-17"]);
    expect(d.message).toMatch(/not exam days, so they stay normal working days/);
  });
});

describe("kind declines", () => {
  it("say thanks, why, the details and what to do; never a bare 'rejected'", () => {
    const m = declineMessage({ what: "casual leave request", reason: "this month's casual leave is used.", details: ["Used on 3 Dec 2026"], next: "request again from 1 Jan 2027." });
    expect(m).toMatch(/^Thank you for raising your casual leave request/);
    expect(m).toMatch(/\*\*Why:\*\* this month's casual leave is used\.\n• Used on 3 Dec 2026/);
    expect(m).toMatch(/\*\*What you can do:\*\* request again/);
    expect(m).not.toMatch(/\brejected\b/i);
  });
  it("the casual limit names the day already used and when to ask again", async () => {
    const d = await decideLeave(
      { id: 3, type: "casual", startAt: at("2026-12-22"), endAt: at("2026-12-22", "12:00"), reason: "bank work", createdAt: at("2026-12-20") },
      [{ type: "casual", startAt: at("2026-12-03"), status: "approved" }], { llm: new NoLlm() });
    expect(d.outcome).toBe("reject");
    expect(d.message).toMatch(/already approved this month: 3 Dec 2026/);
    expect(d.message).toMatch(/from 1 Jan 2027/);
  });
});

describe("strict official proof (flowchart 2026-12-13: letterhead / signature mandatory)", () => {
  it("strict: letterhead, institution name or signature count; a portal screenshot or an email alone does not", () => {
    expect(officialProof(ocr("Exam Time Table\n15/12/2026 Machine Learning\nSd/-\nRegistrar"), { strict: true })).toBe("signature");
    expect(officialProof(ocr("Gautam Buddha University\nExam Time Table\n15/12/2026 Machine Learning"), { strict: true })).toBe("letterhead");
    expect(officialProof(ocr("1:56\nVTOP\nExam Schedule\n15-12-2026 CSE3001"), { strict: true })).toBeNull();
    expect(officialProof(ocr("From: Exam Office\nTo: students\nSubject: Schedule\n15/12/2026 Machine Learning"), { strict: true })).toBeNull();
    // off (default): unchanged
    expect(officialProof(ocr("1:56\nVTOP\nExam Schedule\n15-12-2026 CSE3001"))).toBe("portal");
  });
});
