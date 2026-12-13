import { classifyByRules } from "./ticketAgent.js";

/**
 * Automatic answers for four kinds of support tickets (user's rules, 2026-12-13). Pure: no Discord, no DB.
 *
 *   completion  completion letter / certificate / LOR: given only after the project handover. While still
 *               working, the intern makes a letter on the company letterhead in EMS.
 *   refund      deposit / refund: passed to the Manager and HR.
 *   alt_account EMS login, /link, "my account": ask Name, Project, Module and Pod, Email; if our records
 *               agree on the project, fix the account; otherwise pass to HR.
 *   handover    project handover meeting: ask the preferred day, then pass it to the Manager.
 *
 * The ticket type comes from the shared classifier (src/ai/ticketRag.ts); everything after that is fixed rules
 * (no LLM). Anything else gets no automatic answer and stays with staff as before.
 */

export type TicketKind = "completion" | "refund" | "alt_account" | "handover" | "inactive";

export interface TicketText {
  subject: string;
  /** The opener's own messages (the details typed in the form first). */
  messages: string[];
}

export interface Classified {
  kind: TicketKind | null;
  /** completion tickets that also ask about the deposit refund */
  alsoRefund?: boolean;
  /** Why (logs and the replay report only). */
  why: string;
}

/** The ticket types of the shared classifier (kb/tickets/intents.json) this bot answers. */
const KIND_OF: Record<string, TicketKind> = {
  completion_letter: "completion",
  deposit_refund: "refund",
  account_access: "alt_account",
  handover_meeting: "handover",
  inactive_member: "inactive",
};

/** What the shared ticket classifier (src/ai/ticketRag.ts) says about one text; null = unsure. */
export type IntentOf = (text: string) => {
  intent: { id: string };
  also: { id: string }[];
  ranked?: { intent: { id: string }; lex: number; fused: number }[];
} | null;

/**
 * A second topic: in the classifier's `also`, or the runner-up scoring above the classifier's own "sure"
 * level (0.45) with some of its words in the text. `also` alone misses "Completion Certificate and Security
 * Deposit Refund" (the refund wins by too much), so the deposit would never be passed on.
 */
const SECOND_TOPIC = 0.5;
function asksToo(r: NonNullable<ReturnType<IntentOf>>, id: string): boolean {
  if (r.also.some((a) => a.id === id)) return true;
  const second = r.ranked?.[1];
  return second?.intent.id === id && second.fused >= SECOND_TOPIC && second.lex > 0;
}

function fromIntent(r: ReturnType<IntentOf>): Classified {
  if (!r) return { kind: null, why: "classifier unsure" };
  const main = r.intent.id;
  // a certificate and the deposit in one ticket: the completion answer, with the refund passed on too
  if (main === "completion_letter") {
    const alsoRefund = asksToo(r, "deposit_refund");
    return { kind: "completion", alsoRefund, why: alsoRefund ? "completion letter + refund" : "completion letter" };
  }
  if (main === "deposit_refund" && asksToo(r, "completion_letter")) return { kind: "completion", alsoRefund: true, why: "refund + completion letter" };
  const kind = KIND_OF[main];
  return kind ? { kind, why: main } : { kind: null, why: `no automatic answer (${main})` };
}

/**
 * Pure. Which of the four kinds a ticket is, or null for "leave it to staff". The ticket type comes from the
 * shared classifier (`intentOf`, BM25 + local embeddings) on the subject and the form details; when that is
 * unsure, on the subject alone. Sensitive matters and quitting (rules over the whole text) always stay with a
 * person. Misread tickets are fixed by adding phrasings to kb/tickets/intents.json.
 */
export function classifyTicket(t: TicketText, intentOf: IntentOf): Classified {
  const base = classifyByRules({ subject: t.subject, messages: t.messages });
  if (base === "sensitive") return { kind: null, why: "sensitive topic" };
  if (base === "discontinuation") return { kind: null, why: "discontinuation" };
  const details = t.messages.filter((m) => m.trim());
  const full = details.length ? intentOf([t.subject, ...details].join("\n")) : null;
  return fromIntent(full ?? intentOf(t.subject));
}

/** Pure. Whether the form details say something (at least three real words, not "na", "help", "."). */
export function hasDetails(details: string): boolean {
  const words = details.toLowerCase().match(/[a-z]{2,}/g) ?? [];
  return words.filter((w) => !["na", "nil", "none", "help", "please", "pls", "plz", "urgent", "sir", "mam", "maam", "hi", "hello"].includes(w)).length >= 3;
}

// ---------------------------------------------------------------------------
// Parsing the intern's answers

export interface ProjectRef {
  key: string;
  name: string;
  modules: number;
  podsPerModule: number;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Pure. The project named in free text (by name or key, ignoring spaces and case); longest name wins. */
export function findProjectIn(text: string, projects: ProjectRef[]): ProjectRef | undefined {
  const flat = norm(text);
  const hits = projects.filter((p) => {
    const n = norm(p.name);
    const k = norm(p.key);
    return (n.length >= 3 && flat.includes(n)) || (k.length >= 3 && flat.includes(k));
  });
  return hits.sort((a, b) => norm(b.name).length - norm(a.name).length)[0];
}

export interface AltDetails {
  name?: string;
  project?: ProjectRef;
  /** What the intern typed for the project when it matched none of ours. */
  projectText?: string;
  module?: number;
  pod?: number;
  email?: string;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/** The value after "Label:" / "Label -" on its own line, if the intern used labels. */
function labelled(text: string, label: RegExp): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(new RegExp(`^\\s*(?:\\d+[.)]\\s*)?(?:${label.source})\\s*(?:name)?\\s*[:=\\-–]\\s*(.+)$`, "i"));
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return undefined;
}

/** Pure. Name, project, module, pod and email from the intern's reply (labelled or loose). */
export function parseAltDetails(text: string, projects: ProjectRef[]): AltDetails {
  const out: AltDetails = {};
  const email = text.match(EMAIL)?.[0];
  if (email) out.email = email.toLowerCase();

  const projLine = labelled(text, /project/);
  out.project = findProjectIn(projLine ?? text, projects) ?? (projLine ? findProjectIn(text, projects) : undefined);
  if (!out.project && projLine) out.projectText = projLine;

  const mod = text.match(/\b(?:module|mod)\s*[:#\-–]?\s*(\d{1,2})\b|\bM\s?(\d{1,2})\b/i);
  if (mod) out.module = Number(mod[1] ?? mod[2]);
  const pod = text.match(/\bpod\s*[:#\-–]?\s*(\d{1,2})\b|\bP\s?(\d{1,2})\b/i);
  if (pod) out.pod = Number(pod[1] ?? pod[2]);

  const nameLine = labelled(text, /(?:full\s*)?name/);
  if (nameLine && !EMAIL.test(nameLine)) out.name = nameLine.replace(/[*_`]/g, "").slice(0, 80);
  else {
    // Unlabelled: the first line that is only letters and spaces (2-5 words) is taken as the name.
    const line = text.split(/\r?\n/).map((l) => l.replace(/^\s*\d+[.)]\s*/, "").trim()).find((l) => /^[A-Za-z][A-Za-z .']{2,60}$/.test(l) && l.split(/\s+/).length >= 2 && l.split(/\s+/).length <= 5 && !findProjectIn(l, projects));
    if (line) out.name = line;
  }
  return out;
}

/** Pure. What is still missing from the four details (module/pod only when the project has them). */
export function missingAltDetails(d: AltDetails): string[] {
  const miss: string[] = [];
  if (!d.name) miss.push("your full name");
  // a project we don't know is not "missing": it is decided (and passed to HR) instead of asked again
  if (!d.project && !d.projectText) miss.push("your project");
  if (d.project && d.project.modules > 0 && !d.module) miss.push("your module number");
  if (d.project && d.project.podsPerModule > 0 && !d.pod) miss.push("your pod number");
  if (!d.email) miss.push("the email you gave in the internship form");
  return miss;
}

/** What we hold about the person who opened the ticket. */
export interface AltRecords {
  /** Project / module / pod / batch of this Discord account (current roles first, then the saved profile). */
  account?: { project?: string; module?: number | null; pod?: number | null; batch?: string | null };
  /** The same person's other Discord account, found by name in our members list. */
  main?: { id: string; project?: string | null; module?: number | null; pod?: number | null; batch?: string | null };
  /** The Tenure Completed form, if they filled it. */
  tenure?: { project?: string | null; moduleNum?: number | null; podNum?: number | null; email?: string | null };
  /** The email EMS holds for this Discord account (portal login or roster form, main or alt id). */
  emsEmail?: string | null;
  /** The email EMS holds for the other account. */
  mainEmsEmail?: string | null;
  /** EMS could not be asked (integration off, down). */
  emsUnavailable?: boolean;
  /** Batches the org knows, newest last. */
  batches: string[];
}

export type AltOutcome =
  | { action: "update"; project: string; key: string; module?: number; pod?: number; batch: string; from: "account" | "main" | "tenure" }
  | { action: "already_correct"; project: string }
  | { action: "hr"; reason: string };

const same = (a?: string | null, b?: string | null) => !!a && !!b && norm(a) === norm(b);
const sameEmail = (a?: string | null, b?: string | null) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Pure. Decide an alt-account ticket from the intern's details and our records.
 * The project must match a record that is tied to this person:
 *   - this Discord account's own roles / profile, or
 *   - the Tenure Completed form this account filled, or
 *   - another account with the same name, but only when EMS confirms the email they gave belongs to it
 *     (or to this account).
 * An email that EMS holds for this account and that differs from the one given always goes to HR.
 */
export function decideAlt(d: AltDetails, r: AltRecords): AltOutcome {
  const p = d.project;
  if (!p) return { action: "hr", reason: "project not recognised" };
  if (r.emsEmail && d.email && !sameEmail(r.emsEmail, d.email)) return { action: "hr", reason: "email does not match the one EMS has for this account" };

  const check = (rec: { project?: string | null; module?: number | null; pod?: number | null }) => {
    if (!same(rec.project, p.name) && !same(rec.project, p.key)) return "project";
    if (rec.module && d.module && rec.module !== d.module) return "module";
    if (rec.pod && d.pod && rec.pod !== d.pod) return "pod";
    return null;
  };
  const inRange = (!d.module || d.module <= Math.max(p.modules, 0)) && (!d.pod || d.pod <= Math.max(p.podsPerModule, 0));
  if (!inRange) return { action: "hr", reason: "module or pod is outside the project's range" };

  const fallbackBatch = r.batches[r.batches.length - 1];
  const pick = (rec: { module?: number | null; pod?: number | null; batch?: string | null }, from: "account" | "main" | "tenure"): AltOutcome => {
    const batch = rec.batch ?? r.account?.batch ?? fallbackBatch;
    if (!batch) return { action: "hr", reason: "no batch on record" };
    const module = p.modules > 0 ? (rec.module ?? d.module ?? undefined) : undefined;
    const pod = p.podsPerModule > 0 ? (rec.pod ?? d.pod ?? undefined) : undefined;
    return { action: "update", project: p.name, key: p.key, module, pod, batch, from };
  };

  // 1. This account already carries a project.
  if (r.account?.project) {
    const bad = check(r.account);
    if (bad) return { action: "hr", reason: `${bad} does not match this account's record` };
    const a = r.account;
    const complete = (p.modules === 0 || !!a.module) && (p.podsPerModule === 0 || !!a.pod);
    if (complete) return { action: "already_correct", project: p.name };
    return pick(a, "account");
  }
  // 2. The Tenure Completed form this account filled.
  if (r.tenure?.project) {
    const bad = check({ project: r.tenure.project, module: r.tenure.moduleNum, pod: r.tenure.podNum });
    if (bad) return { action: "hr", reason: `${bad} does not match the Tenure Completed form` };
    if (r.tenure.email && d.email && !sameEmail(r.tenure.email, d.email)) return { action: "hr", reason: "email does not match the Tenure Completed form" };
    return pick({ module: r.tenure.moduleNum, pod: r.tenure.podNum }, "tenure");
  }
  // 3. The other account (same name), only with EMS confirming the email.
  if (r.main) {
    const bad = check(r.main);
    if (bad) return { action: "hr", reason: `${bad} does not match the record of the other account` };
    if (r.emsUnavailable) return { action: "hr", reason: "EMS could not confirm the email" };
    if (!sameEmail(r.mainEmsEmail, d.email) && !sameEmail(r.emsEmail, d.email)) return { action: "hr", reason: "EMS does not confirm the email for the other account" };
    return pick(r.main, "main");
  }
  return { action: "hr", reason: "no record of this intern found" };
}

const DAYS = /\b(mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?|sun)(day)?\b|\b(today|tomorrow|day after tomorrow|next week|this week|weekend)\b|\b\d{1,2}(st|nd|rd|th)?\s*(of\s*)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s*\d{1,2}\b|\b\d{1,2}[/.-]\d{1,2}([/.-]\d{2,4})?\b/i;

/** Pure. Whether the reply names a day (weekday, date, "tomorrow"...). */
export function namesADay(text: string): boolean {
  return DAYS.test(text);
}

/** Pure. A yes / no answer to "have you handed over your project?", or null when unclear. */
export function yesNo(text: string): boolean | null {
  const t = text.toLowerCase().trim();
  // the first word answers the question ("Yes, done, but I haven't got the letter" is a yes)
  if (/^(yes|yeah|yep|yup|ya|done|completed)\b/.test(t)) return true;
  if (/^(no|nope|not yet|nah)\b/.test(t)) return false;
  if (/\b(not yet|no|nope|not done|haven'?t|have not|still working|ongoing|in progress|not completed)\b/.test(t)) return false;
  if (/\b(yes|yeah|yep|done|completed|handed over|already|finished|over)\b/.test(t)) return true;
  return null;
}

// ---------------------------------------------------------------------------
// Messages (one place to edit wording; kind and simple)

/** The EMS page where an intern makes a letter on the company letterhead. */
export const LETTERHEAD_PAGE_DEFAULT = "EMS → Documents → Letter Head";

/** The Letter Head questions for what EMS does not hold. */
function letterQuestions(missing: ("gender" | "domain")[], domains: string[]): string[] {
  const q: string[] = [];
  if (missing.includes("gender")) q.push("• How the letter should refer to you: **He**, **She** or **They**");
  if (missing.includes("domain")) q.push(`• Your internship domain${domains.length ? `, one of: ${domains.map((d) => `**${d}**`).join(", ")}` : ""}`);
  return q;
}

export const MSG = {
  completionHanded: (alsoRefund: boolean) =>
    [
      "Thank you for reaching out, and congratulations on completing your project! 🎉",
      "Our records show your project handover is done, so your request for the completion letter has been passed to the Manager. You'll receive it by email once it is issued, so there's no need to raise another ticket.",
      alsoRefund ? "Your deposit refund question has been passed on as well." : "",
    ].filter(Boolean).join("\n\n"),
  completionAsk: (page: string, alsoRefund: boolean) =>
    [
      "Thank you for reaching out!",
      "A completion letter (and LOR) is given once you have **handed over your project**.",
      `• **Still working on your project and need a letter now** (for college, for example)? You can make one yourself on the company letterhead in EMS: **${page}**. It shows how many weeks you have completed so far.`,
      "• **Already handed over your project?** Reply **yes** here and I'll pass your request to the Manager.",
      alsoRefund ? "Your deposit refund question has been passed to the Manager and HR, and they will update you here." : "",
    ].filter(Boolean).join("\n"),
  completionYes: "Thank you! I've passed your completion letter request to the Manager to confirm your handover. You'll receive the letter by email once it is issued.",
  completionNo: (page: string) => `No problem. Your completion letter will be ready after the handover. Until then, you can make a letter on the company letterhead yourself in EMS: **${page}**. All the best with your project!`,
  /** TICKET_LETTERHEAD: the Letter Head PDF is attached to this message. */
  letterheadSent: (alsoRefund: boolean) =>
    [
      "Thank you for reaching out!",
      "A completion letter (and LOR) is given once you have **handed over your project**. Until then, here is your **Letter Head**: a certificate on the company letterhead that shows how many weeks of the internship you have completed so far. You can use it for your college. 📄",
      "• **Already handed over your project?** Reply **yes** here and I'll pass your completion letter request to the Manager.",
      alsoRefund ? "Your deposit refund question has been passed to the Manager and HR, and they will update you here." : "",
    ].filter(Boolean).join("\n"),
  letterheadAsk: (missing: ("gender" | "domain")[], domains: string[], alsoRefund: boolean) =>
    [
      "Thank you for reaching out!",
      "A completion letter (and LOR) is given once you have **handed over your project**. Until then, I can make your **Letter Head** right here: a certificate on the company letterhead that shows how many weeks you have completed so far.",
      `For the letter, please reply with:`,
      ...letterQuestions(missing, domains),
      "*(Already handed over your project? Reply **yes** instead.)*",
      alsoRefund ? "Your deposit refund question has been passed to the Manager and HR, and they will update you here." : "",
    ].filter(Boolean).join("\n"),
  letterheadAskAgain: (missing: ("gender" | "domain")[], domains: string[]) =>
    ["Thank you! I still need:", ...letterQuestions(missing, domains)].join("\n"),
  letterheadHr: "Thank you for reaching out! I couldn't make your letter automatically, so I've passed your request to HR. They will help you here, so there's no need to raise another ticket.",
  completionNoSent: "No problem. Your completion letter will be ready after the handover; until then you can use the Letter Head above. All the best with your project!",
  /** TICKET_COMPLETION: the Completion Certificate PDF is attached to this message. */
  certificateSent: (alsoRefund: boolean) =>
    [
      "Congratulations on completing your internship! 🎉",
      "Here is your **Internship Completion Certificate**. Your project is complete and you were present in the Final Handover Meeting, so it has been released to you.",
      alsoRefund ? "Your deposit refund question has been passed to the Manager and HR, and they will update you here." : "",
    ].filter(Boolean).join("\n"),
  certificateAsk: (missing: ("gender" | "domain")[], domains: string[], alsoRefund: boolean) =>
    [
      "Congratulations on completing your internship! 🎉 Your **Completion Certificate** has been released.",
      "To make it, please reply with:",
      ...letterQuestions(missing, domains),
      alsoRefund ? "Your deposit refund question has been passed to the Manager and HR, and they will update you here." : "",
    ].filter(Boolean).join("\n"),
  certificateNotEligible: (projects: string[]) =>
    [
      `Thank you for reaching out! ${projects.length ? `Your project (**${projects.join("**, **")}**) is` : "Your project is"} marked complete, but you are not marked present in the **Final Handover Meeting**.`,
      "The Completion Certificate is given only to interns who attended the Final Handover Meeting, so you are not eligible for it right now.",
      "I've passed your request to the Manager and HR. If you did attend, they will check and update you here, so there's no need to raise another ticket.",
    ].join("\n"),
  certificateExtension: (until: string | null) =>
    [
      "Thank you for reaching out! Your project submission is marked **Incomplete**, so you have a **1-week extension**" + (until ? ` (until **${until}**)` : "") + " to finish it.",
      "Once your Manager marks your submission Complete, your Completion Certificate is released, and you can ask for it here again.",
    ].join("\n"),
  certificatePendingMark:
    "Thank you for reaching out! You attended the Final Handover Meeting. Your Manager still has to mark your project submission; once it is marked Complete, your Completion Certificate is released. I've asked the Manager to do that, and you'll get an update here.",
  certificateRefused:
    "Thank you for reaching out. Your project submission was still incomplete after the 1-week extension, and the company has decided not to give the Completion Certificate. I've passed your message to the Manager in case you have questions.",
  certificateHr: "Thank you for reaching out! Your Completion Certificate has been released, but I couldn't make it automatically, so I've passed your request to HR. They will send it to you here, so there's no need to raise another ticket.",
  refund: "Thank you for reaching out about your deposit refund. I've passed this to the Manager and HR, who handle refunds. They will update you here, so there's no need to raise another ticket.",
  altAsk: [
    "Thank you for reaching out! Many interns joined Discord with two accounts, and a second account is not linked to EMS. Let me check your details.",
    "Please reply here with:",
    "1. **Name:** your full name",
    "2. **Project:**",
    "3. **Module and Pod:** (for example Module 2, Pod 3)",
    "4. **Email:** the email you gave in the internship form",
  ].join("\n"),
  altMissing: (miss: string[]) => `Thank you! I still need ${miss.join(", ").replace(/, ([^,]*)$/, " and $1")}. Please reply with ${miss.length > 1 ? "them" : "it"} here.`,
  altUpdated: (where: string) =>
    [
      `Thank you! Your details match our records, so I've updated this account: **${where}**.`,
      "To sign in to EMS, type `/link` here in the server. If you already have a portal account, use `/reset-password` with your email.",
      "If it still doesn't work, reply here and HR will help.",
    ].join("\n"),
  altCorrect: (project: string) =>
    [
      `Thank you! Your details are already correct in our records (**${project}**).`,
      "To sign in to EMS, type `/link` here in the server. If you already have a portal account, use `/reset-password` with your email.",
      "If it still doesn't work, reply here and HR will help.",
    ].join("\n"),
  altHr: "Thank you for the details. I couldn't confirm them against our records myself, so I've passed your ticket to HR. They will check and update you here.",
  stillStuck: "Thank you for letting me know. I've passed this to HR with your details, and they will help you here.",
  askDetails: "Thank you for reaching out! Could you tell me a little more about what you need? A few lines about your question help me (or the right person) answer you quickly.",
  handoverAsk: "Thank you for reaching out about your project handover meeting! Which day would you prefer for the meeting? Please reply with the day (and a time, if you have one in mind).",
  handoverAskAgain: "Thank you! Could you tell me the day you'd prefer, for example **Monday** or **16 Dec**?",
  handoverDone: "Thank you! I'll share this with the Manager; according to their schedule they will send you a confirmation.",
} as const;
