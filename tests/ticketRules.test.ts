import { describe, it, expect } from "vitest";
import { TicketRag } from "../src/ai/ticketRag.js";
import {
  classifyTicket, decideAlt, hasDetails, findProjectIn, missingAltDetails, namesADay, parseAltDetails, yesNo, MSG,
  type AltRecords, type ProjectRef,
} from "../src/ai/ticketRules.js";

// Automatic ticket answers (user's rules 2026-12-13): completion / refund / alt account / handover meeting.
const PROJECTS: ProjectRef[] = [
  { key: "op-sour", name: "Op Sour", modules: 2, podsPerModule: 10 },
  { key: "cybreach", name: "CyBreach", modules: 5, podsPerModule: 4 },
  { key: "ctem", name: "CTEM", modules: 0, podsPerModule: 0 },
  { key: "grc-20", name: "GRC 2", modules: 2, podsPerModule: 0 },
];
// the shared classifier as it runs in the bot (kb/ + the local embedding model when present)
const rag = TicketRag.load("kb");
const t = (subject: string, ...messages: string[]) => classifyTicket({ subject, messages }, (x) => rag.classify(x));

describe("classifyTicket", () => {
  it("handover meetings", () => {
    expect(t("Project Handover Meeting").kind).toBe("handover");
    expect(t("Regarding handover meeting").kind).toBe("handover");
    // a handover meeting ticket that also mentions the certificate is still about the meeting
    expect(t("Project handover meeting", "I need the certificate for college, please schedule it").kind).toBe("handover");
  });
  it("completion letters, certificates and LORs; refund noted alongside", () => {
    expect(t("Internship completion").kind).toBe("completion");
    expect(t("Request for Internship Completion Certificate for College Submission").kind).toBe("completion");
    expect(t("Need LOR").kind).toBe("completion");
    const both = t("Internship Completion Certificate, LOR, Security Deposit Refund");
    expect(both).toMatchObject({ kind: "completion", alsoRefund: true });
    // "handover done, need my certificate" is a completion request, not a meeting
    expect(t("Handover done", "please send my completion certificate").kind).toBe("completion");
  });
  it("deposit refunds", () => {
    expect(t("Not received my security deposit").kind).toBe("refund");
    expect(t("Refund", "when will I get the 500 rupees back").kind).toBe("refund");
  });
  it("EMS / account problems, but not leave or attendance on the portal", () => {
    expect(t("/link").kind).toBe("alt_account");
    expect(t("EMS login credentials").kind).toBe("alt_account");
    expect(t("Unable to access ems portal").kind).toBe("alt_account");
    expect(t("Ems password reset issue").kind).toBe("alt_account");
    expect(t("Inactivity Showing in M2 P1 Portal Due to Extension of Practical Examination").kind).toBeNull();
  });
  it("the subject decides first; long details only when the subject says nothing", () => {
    expect(t("Certificate", "Handover and demo done, please send my certificate").kind).toBe("completion");
    expect(t("Request", "Handover and demo done, please send my certificate").kind).toBe("completion");
    expect(t("Repo access", "I can't log in to GitHub, password reset does not help").kind).toBeNull();
    expect(t("Help", "I can't log in to the EMS portal").kind).toBe("alt_account");
    expect(t("Project handover meeting", "the handover is done from my side, need a slot").kind).toBe("handover");
  });
  it("everything else stays with staff, sensitive matters and quitting always", () => {
    expect(t("GitHub repo link").kind).toBeNull();
    // Team Lead reports are their own kind (flowchart 2026-12-13); with TEAM_REPORTS_AUTO off ticketAuto leaves them with staff.
    expect(t("teammates not responding").kind).toBe("inactive");
    expect(t("sick leave").kind).toBeNull();
    expect(t("Request to quit the Internship").kind).toBeNull();
    expect(t("Certificate", "my TL was abusive to me").kind).toBeNull();
  });
});

describe("parseAltDetails", () => {
  it("reads labelled answers", () => {
    const d = parseAltDetails("1. Name: Asha Verma\n2. Project: Op Sour\n3. Module and Pod: Module 2, Pod 3\n4. Email: Asha.V@example.com", PROJECTS);
    expect(d).toMatchObject({ name: "Asha Verma", project: { key: "op-sour" }, module: 2, pod: 3, email: "asha.v@example.com" });
    expect(missingAltDetails(d)).toEqual([]);
  });
  it("reads loose answers and short M2 P3 forms", () => {
    const d = parseAltDetails("Asha Verma\nopsour M2 P3\nasha@example.com", PROJECTS);
    expect(d).toMatchObject({ name: "Asha Verma", project: { key: "op-sour" }, module: 2, pod: 3, email: "asha@example.com" });
  });
  it("names what is missing; module/pod only when the project has them", () => {
    expect(missingAltDetails(parseAltDetails("Name: Asha Verma\nProject: CTEM", PROJECTS))).toEqual(["the email you gave in the internship form"]);
    expect(missingAltDetails(parseAltDetails("Name: Asha Verma\nProject: GRC 2\nasha@example.com", PROJECTS))).toEqual(["your module number"]);
    const unknown = parseAltDetails("Name: Asha Verma\nProject: Moon Base\nModule 1 Pod 1\nasha@example.com", PROJECTS);
    expect(unknown.projectText).toBe("Moon Base");
    expect(missingAltDetails(unknown)).toEqual([]);
    expect(decideAlt(unknown, { batches: ["Batch 2026"] })).toEqual({ action: "hr", reason: "project not recognised" });
  });
  it("findProjectIn ignores case and spaces and prefers the longest name", () => {
    expect(findProjectIn("I am in CYBREACH", PROJECTS)?.key).toBe("cybreach");
    expect(findProjectIn("nothing here", PROJECTS)).toBeUndefined();
  });
});

describe("decideAlt", () => {
  const op = PROJECTS[0]!;
  const details = { name: "Asha Verma", project: op, module: 2, pod: 3, email: "asha@example.com" };
  const base: AltRecords = { batches: ["Batch 2025", "Batch 2026"] };

  it("this account's own record matches but lacks the pod → update from the account", () => {
    expect(decideAlt(details, { ...base, account: { project: "Op Sour", module: 2, pod: null, batch: "Batch 2026" } }))
      .toEqual({ action: "update", project: "Op Sour", key: "op-sour", module: 2, pod: 3, batch: "Batch 2026", from: "account" });
  });
  it("already complete and matching → nothing to change", () => {
    expect(decideAlt(details, { ...base, account: { project: "Op Sour", module: 2, pod: 3 } })).toEqual({ action: "already_correct", project: "Op Sour" });
  });
  it("project on record differs → HR", () => {
    expect(decideAlt(details, { ...base, account: { project: "CyBreach", module: 1, pod: 1 } })).toMatchObject({ action: "hr" });
  });
  it("an EMS email for this account that differs → HR, whatever else matches", () => {
    expect(decideAlt(details, { ...base, account: { project: "Op Sour" }, emsEmail: "someone@else.com" })).toMatchObject({ action: "hr" });
  });
  it("second account: the other account's project, confirmed by EMS email → update from main", () => {
    const r = { ...base, main: { id: "main1", project: "Op Sour", module: 2, pod: 3, batch: "Batch 2025" }, mainEmsEmail: "ASHA@example.com" };
    expect(decideAlt(details, r)).toMatchObject({ action: "update", from: "main", batch: "Batch 2025", module: 2, pod: 3 });
  });
  it("second account without EMS confirming the email → HR", () => {
    const main = { id: "main1", project: "Op Sour", module: 2, pod: 3 };
    expect(decideAlt(details, { ...base, main, mainEmsEmail: "other@example.com" })).toMatchObject({ action: "hr" });
    expect(decideAlt(details, { ...base, main, emsUnavailable: true })).toMatchObject({ action: "hr", reason: "EMS could not confirm the email" });
  });
  it("the Tenure Completed form counts as this account's record", () => {
    const r = { ...base, tenure: { project: "Op Sour", moduleNum: 2, podNum: 3, email: "asha@example.com" } };
    expect(decideAlt(details, r)).toMatchObject({ action: "update", from: "tenure", batch: "Batch 2026" });
    expect(decideAlt({ ...details, email: "x@y.com" }, r)).toMatchObject({ action: "hr" });
  });
  it("no record at all, or a module out of range → HR", () => {
    expect(decideAlt(details, base)).toMatchObject({ action: "hr", reason: "no record of this intern found" });
    expect(decideAlt({ ...details, module: 7 }, { ...base, account: { project: "Op Sour" } })).toMatchObject({ action: "hr" });
  });
});

describe("answers", () => {
  it("namesADay accepts weekdays, dates and 'tomorrow'", () => {
    for (const s of ["Monday", "next tuesday at 4pm", "16 Dec", "Dec 16", "16/12", "tomorrow"]) expect(namesADay(s)).toBe(true);
    expect(namesADay("any time works")).toBe(false);
  });
  it("hasDetails: at least three real words", () => {
    for (const x of ["", ".", "help", "please help sir", "na"]) expect(hasDetails(x)).toBe(false);
    expect(hasDetails("I need my completion certificate")).toBe(true);
  });
  it("yesNo", () => {
    expect(yesNo("Yes, handed over last week")).toBe(true);
    expect(yesNo("not yet, still working")).toBe(false);
    expect(yesNo("hmm")).toBeNull();
    expect(yesNo("Yes, handover is done, I haven't received the letter")).toBe(true);
    expect(yesNo("No, I haven't finished yet")).toBe(false);
  });
  it("the handover reply is the user's exact sentence", () => {
    expect(MSG.handoverDone).toContain("I'll share this with the Manager; according to their schedule they will send you a confirmation");
  });
  it("the alt-account question asks for exactly the four details", () => {
    for (const w of ["Name", "Project", "Module and Pod", "Email"]) expect(MSG.altAsk).toContain(`**${w}:**`);
  });
});
