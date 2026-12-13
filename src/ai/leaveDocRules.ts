import type { OcrText } from "./ocr.js";

/**
 * Fixed rules over OCRia-nano text for leave documents (user 2026-12-12: OCR + rules only, no LLM).
 * Produces the same fields the vision model used to return, so decideLeave's checks are unchanged.
 * Indian dates are day-first.
 */

/** below this the read is too weak to judge (→ re-upload, then exception; never a reject) */
export const MIN_CONFIDENCE = 0.6;
/** at or above this, a missing name means another person's document */
export const SURE_CONFIDENCE = 0.85;

export interface CertificateFields {
  isMedicalCertificate: boolean;
  patientName: string;
  nameMatches: "yes" | "no" | "unclear";
  coversFrom: string;
  coversTo: string;
  doctorOrClinic: string;
  registrationNumber: string;
  legible: boolean;
}

export interface TimetableFields {
  isExamTimetable: boolean;
  examDates: string[];
  legible: boolean;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MON = "(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
const ORD = "(?:st|nd|rd|th)?";

function ymd(y: number, m: number, d: number): string | null {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCMonth() !== m - 1) return null;
  return t.toISOString().slice(0, 10);
}

export interface FoundDate { date: string; index: number; end: number }

/** Every date in the text, in order. yearHint fills dates written without a year ("15 Dec", "15/12"). */
export function findDates(text: string, yearHint?: number): FoundDate[] {
  const out: FoundDate[] = [];
  const taken: [number, number][] = [];
  const add = (date: string | null, index: number, len: number) => {
    if (!date || taken.some(([a, b]) => index < b && index + len > a)) return;
    taken.push([index, index + len]);
    out.push({ date, index, end: index + len });
  };
  const mon = (s: string) => MONTHS.indexOf(s.slice(0, 3).toLowerCase()) + 1;
  for (const m of text.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)) add(ymd(+m[1]!, +m[2]!, +m[3]!), m.index!, m[0].length);
  for (const m of text.matchAll(/\b(\d{1,2})\s*[/\-.]\s*(\d{1,2})\s*[/\-.]\s*(\d{4}|\d{2})\b/g)) add(ymd(+m[3]!, +m[2]!, +m[1]!), m.index!, m[0].length);
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})${ORD}[\\s\\-.,]*(?:of\\s+)?${MON}[\\s\\-.,']*(\\d{4}|\\d{2})?\\b`, "gi"))) {
    const y = m[3] ? +m[3] : yearHint;
    if (y) add(ymd(y, mon(m[2]!), +m[1]!), m.index!, m[0].length);
  }
  for (const m of text.matchAll(new RegExp(`\\b${MON}\\s+(\\d{1,2})${ORD},?\\s*(\\d{4})?\\b`, "gi"))) {
    const y = m[3] ? +m[3] : yearHint;
    if (y) add(ymd(y, mon(m[1]!), +m[2]!), m.index!, m[0].length);
  }
  if (yearHint) for (const m of text.matchAll(/\b(\d{1,2})[/.](\d{1,2})\b(?![/\-.]\d)/g)) add(ymd(yearHint, +m[2]!, +m[1]!), m.index!, m[0].length);
  return out.sort((a, b) => a.index - b.index);
}

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** words that make a date range a rest period (not a validity period or a prescription) */
const REST = /\b(rest|unfit|not\s+fit|leave|absent|absence|bed\s*rest|off\s+duty|recuperat\w*|sick|illness|hospitali[sz]ed|admitted|treatment)\b/i;
const restNear = (text: string, from: number, to: number) => REST.test(text.slice(Math.max(0, from - 120), Math.min(text.length, to + 40)));

/** The rest period on a certificate: "from A to B", "A - B", "4th to 7th Dec 2026", "N days from A" / "from A for N days". */
export function restPeriod(text: string, yearHint?: number): { from: string; to: string } | null {
  const dates = findDates(text, yearHint);
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})${ORD}\\s*(?:to|till|until|-|–|—)\\s*(\\d{1,2})${ORD}[\\s\\-.,]*(?:of\\s+)?${MON}[\\s\\-.,']*(\\d{4})?`, "gi"))) {
    const y = m[4] ? +m[4] : yearHint;
    const mo = MONTHS.indexOf(m[3]!.slice(0, 3).toLowerCase()) + 1;
    const a = y ? ymd(y, mo, +m[1]!) : null, b = y ? ymd(y, mo, +m[2]!) : null;
    if (a && b && a <= b && restNear(text, m.index!, m.index! + m[0].length)) return { from: a, to: b };
  }
  for (let i = 0; i + 1 < dates.length; i++) {
    const between = text.slice(dates[i]!.end, dates[i + 1]!.index);
    if (/^\s*(to|till|until|upto|up\s*to|through|-|–|—)\s*$/i.test(between) && restNear(text, dates[i]!.index, dates[i + 1]!.end)) {
      const [a, b] = [dates[i]!.date, dates[i + 1]!.date];
      if (a <= b) return { from: a, to: b };
    }
  }
  for (const d of dates) {
    const before = text.slice(Math.max(0, d.index - 60), d.index);
    const after = text.slice(d.end, d.end + 40);
    const n = before.match(/(\d{1,2})\s*(?:\(\s*\w+\s*\)\s*)?days?\b[^\d]{0,30}(from|w\.?\s*e\.?\s*f\.?|starting|commencing|beginning)\s*(on\s*)?$/i)
      ?? after.match(/^\s*(?:onwards?\s*)?(?:,\s*)?for\s+(?:a\s+period\s+of\s+)?(\d{1,2})\s*(?:\(\s*\w+\s*\)\s*)?days?\b/i);
    if (n && restNear(text, d.index - 60, d.end + 40)) {
      const days = +n[1]!;
      if (days >= 1 && days <= 60) return { from: d.date, to: addDays(d.date, days - 1) };
    }
  }
  return null;
}

const norm = (s: string) => ` ${s.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

function within1(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, e = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++e > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return e + (a.length - i) + (b.length - j) <= 1;
}

/** How many of the person's name tokens are in the text (one OCR slip allowed in tokens of 5+ letters). */
export function nameHits(name: string, text: string): { hit: number; of: number; matched: string[] } {
  const want = norm(name).trim().split(" ").filter((t) => t.length >= 2);
  const words = norm(text).trim().split(" ");
  const matched: string[] = [];
  for (const t of want) {
    const w = words.find((x) => x === t) ?? (t.length >= 5 ? words.find((x) => within1(x, t)) : undefined);
    if (w) matched.push(w);
  }
  return { hit: matched.length, of: want.length, matched };
}

const legible = (o: OcrText) => o.chars >= 8 && o.confidence >= MIN_CONFIDENCE;
const sure = (o: OcrText) => o.chars >= 30 && o.confidence >= SURE_CONFIDENCE;

// degrees are case-sensitive so "Ms. Riya" or "md" inside words never count as a doctor
const DOCTOR_LINE = (l: string) => /\b(Dr|DR|MBBS|MD|BAMS|BHMS|BUMS|DNB|FRCS|MRCP)\b/.test(l)
  || /hospital|clinic|nursing\s*home|dispensary|medical\s*(centre|center|college|officer)|health\s*(centre|center)|polyclinic|physician/i.test(l);
const REG_NO = /\breg(?:istration|istered|n|d)?\.?\s*(?:no|number|num)?\.?\s*[:\-#.]?\s*([A-Z0-9][A-Z0-9/\-.]{2,})/gi;
/** first registration-number capture that has a digit ("Registered Medical Practitioner" etc. are skipped) */
const regNumber = (t: string) => [...t.matchAll(REG_NO)].map((m) => m[1]!).find((c) => /\d/.test(c)) ?? "";

/** The name the certificate itself labels ("certify that Mr. X", "Name: X", "patient X"), if any. */
export function labelledName(raw: string): string | null {
  const m = raw.match(/(?:certify\s+that|patient'?s?\s+name|name\s+of\s+(?:the\s+)?patient|\bpatient|\bname)\s*[:\-]?\s*(?:(?:mr|ms|mrs|miss|shri|smt|kumari|km|kum|master)\.?\s+)?([A-Za-z][A-Za-z.']*(?:[ \t]+[A-Za-z][A-Za-z.']*){0,3})/i);
  if (!m) return null;
  const stop = /^(is|was|has|had|of|the|a|an|son|daughter|s|d|w|o|aged|age|bearing|suffering|under|from|date|dob|who|and|resident|r)$/i;
  const words = m[1]!.split(/\s+/).map((w) => w.replace(/[.',]+$/, ""));
  const cut = words.findIndex((w) => stop.test(w));
  const name = (cut === -1 ? words : words.slice(0, cut)).join(" ").trim();
  return name.length >= 2 ? name : null;
}

export function readCertificate(o: OcrText, internName?: string, yearHint?: number): CertificateFields {
  const t = o.text;
  const medicalWord = /\b(medical|doctor|dr|hospital|clinic|mbbs|physician)\b/i.test(t);
  const certWord = /certif|\brest\b|advised|treatment|unfit|diagnos|illness|suffering|fit\s+to\s+resume|sick/i.test(t);
  const doctorLine = o.lines.find((l) => DOCTOR_LINE(l.text))?.text.trim() ?? "";
  const period = restPeriod(t, yearHint);
  let nameMatches: CertificateFields["nameMatches"] = "unclear";
  let patientName = "";
  if (internName) {
    const n = nameHits(internName, t);
    patientName = n.matched.join(" ");
    if (n.of && n.hit > 0) nameMatches = "yes";
    else if (sure(o)) {
      // "no" only when the certificate prints another person's name; a name simply not read stays unclear
      const printed = labelledName(t);
      if (printed && nameHits(internName, printed).hit === 0 && nameHits(printed, internName).hit === 0) { nameMatches = "no"; patientName = printed; }
    }
  }
  return {
    isMedicalCertificate: medicalWord && certWord,
    patientName,
    nameMatches,
    coversFrom: period?.from ?? "",
    coversTo: period?.to ?? "",
    doctorOrClinic: doctorLine,
    registrationNumber: regNumber(t),
    legible: legible(o),
  };
}

export function readTimetable(o: OcrText, yearHint?: number): TimetableFields {
  const t = o.text;
  const examDates = [...new Set(findDates(t, yearHint).map((d) => d.date))].sort();
  const exam = /\bexam|examination|\bpaper\b|\bterm\s*end\b/i.test(t);
  const table = /time\s*-?\s*table|schedule|programme|program|date\s*sheet|\bdate\b/i.test(t);
  return { isExamTimetable: exam && (table || examDates.length >= 2), examDates, legible: legible(o) };
}

/** True when the read is confident enough that "wrong document" is a real verdict, not an OCR miss. */
export const isSureRead = sure;

// ---------------------------------------------------------------------------
// Exam timetable conversation (user 2026-12-13): letterhead, generic timetables, subjects.

/** Words that name the issuing institution at the top of an official timetable. */
const INSTITUTION = /\b(university|vidyapeeth|vidyapith|vishwavidyalaya|vishwavidyalay|college|institute|institution|polytechnic|academy|school\s+of|board\s+of\s+examinations?|controller\s+of\s+examinations?|deemed)\b/i;

/** True when one of the first lines names the university / college (the letterhead). */
export function hasLetterhead(o: OcrText, headLines = 6): boolean {
  const head = o.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, headLines).join(" ");
  return INSTITUTION.test(head);
}

const SIGNED = /\b(signature|signed|sd\/-|authori[sz]ed\s+signatory|controller\s+of\s+exam\w*|c\.?o\.?e\.?|registrar|dean|principal|director|h\.?o\.?d\.?|head\s+of\s+(the\s+)?department|exam(ination)?\s+(cell|section|department)|seal|stamp)\b/i;
const PORTAL = /\b(vtop|portal|erp|student\s+(login|corner|dashboard)|logout|my\s+dashboard|exam\s+schedule)\b|[a-z0-9-]+\.(ac\.in|edu(\.in)?)\b/i;
// an email: its From and Subject headers together, or an address on an academic domain ("Date :" alone is common on timetables)
const isEmail = (t: string) => (/\bfrom\s*:/i.test(t) && /\bsubject\s*:/i.test(t)) || /@[a-z0-9-]+(\.[a-z0-9-]+)*\.(ac\.in|edu(\.in)?)\b/i.test(t);

/**
 * Proof that the timetable is official (user 2026-12-13): the institution's name anywhere on it (letterhead,
 * also on a cropped photo), a signature / authority (Controller of Examinations, Registrar, HOD, stamp …),
 * the student portal, or an official email. Returns what was found, or null.
 */
export function officialProof(o: OcrText, { strict = false }: { strict?: boolean } = {}): "letterhead" | "institution" | "signature" | "portal" | "email" | null {
  if (hasLetterhead(o)) return "letterhead";
  if (INSTITUTION.test(o.text)) return "institution";
  if (SIGNED.test(o.text)) return "signature";
  // Flowchart 2026-12-13 ("Letter Head/Signature is mandatory", EXAM_TIMETABLE_STRICT=true): a portal screenshot or
  // an email alone is not enough.
  if (strict) return null;
  if (PORTAL.test(o.text)) return "portal";
  if (isEmail(o.text)) return "email";
  return null;
}

export interface TimetableRow { date: string; subject: string; line: string }

const DAY_NAMES = /\b(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(day|nesday|rsday|urday|sday)?\b\.?/gi;
const TIMES = /\b\d{1,2}[:.]\d{2}\s*(am|pm|a\.m\.|p\.m\.)?(\s*(-|–|to)\s*\d{1,2}[:.]\d{2}\s*(am|pm|a\.m\.|p\.m\.)?)?/gi;
const NOISE = /\b(date|day|time|subject|course|code|paper|session|morning|evening|afternoon|sr\.?\s*no\.?|s\.?\s*no\.?)\b/gi;

/** One row per line that carries a date: the date and what is left once dates, days and times are removed. */
export function timetableRows(o: OcrText, yearHint?: number): TimetableRow[] {
  const rows: TimetableRow[] = [];
  for (const raw of o.text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const dates = findDates(line, yearHint);
    if (!dates.length) continue;
    let rest = line;
    for (const d of [...dates].reverse()) rest = rest.slice(0, d.index) + " " + rest.slice(d.end);
    rest = rest.replace(DAY_NAMES, " ").replace(TIMES, " ").replace(NOISE, " ").replace(/[|_\-–:;,]+/g, " ").replace(/\s+/g, " ").trim();
    for (const d of dates) rows.push({ date: d.date, subject: rest, line });
  }
  return rows;
}

/** Branch names that show up on common (all-branch) timetables. */
const BRANCHES: [string, RegExp][] = [
  ["computer", /\b(computer|comp\.?|cse|cs)\b/i], ["it", /\b(information\s+technology|i\.?t\.?)\b/], ["mechanical", /\bmech(anical)?\b/i],
  ["civil", /\bcivil\b/i], ["electrical", /\belectrical|\beee?\b/i], ["electronics", /\belectronics|e\s*&\s*tc|\bentc\b|\bece\b/i],
  ["chemical", /\bchemical\b/i], ["ai", /\b(ai\s*&\s*ds|ai\s*&\s*ml|artificial\s+intelligence|aids|aiml)\b/i],
  ["instrumentation", /\binstrumentation\b/i], ["production", /\bproduction\b/i], ["biotech", /\bbio\s*-?tech/i],
];

/**
 * A timetable for several branches or programmes: two or more branch names, or several different
 * subjects on the same date (parallel papers). Then the intern must name their own subjects.
 */
export function isGenericTimetable(o: OcrText, rows: TimetableRow[]): boolean {
  const branches = BRANCHES.filter(([, re]) => re.test(o.text)).length;
  if (branches >= 2) return true;
  // several papers a day (morning + evening shift), several batches or several semesters on one sheet
  if (/\bmorning\s+(shift|session)\b/i.test(o.text) && /\b(evening|afternoon)\s+(shift|session)\b/i.test(o.text)) return true;
  const batches = new Set([...o.text.matchAll(/\b(20\d{2})\s*[-–]\s*(20\d{2})\b/g)].map((m) => `${m[1]}-${m[2]}`));
  if (batches.size >= 2) return true;
  const sems = new Set([...o.text.matchAll(/\b(i{1,3}|iv|v|vi{1,3}|[1-8](?:st|nd|rd|th)?)\s+sem(ester)?\b/gi)].map((m) => m[1]!.toLowerCase().replace(/(st|nd|rd|th)$/, "")));
  if (sems.size >= 2) return true;
  const perDate = new Map<string, Set<string>>();
  for (const r of rows) if (r.subject.length >= 3) (perDate.get(r.date) ?? perDate.set(r.date, new Set()).get(r.date)!).add(r.subject.toLowerCase());
  const parallel = [...perDate.values()].filter((s) => s.size >= 2).length;
  return parallel >= 2;
}

const tokens = (s: string) => s.toLowerCase().replace(/[^a-z0-9& ]+/g, " ").split(/\s+/).filter((w) => w.length >= 2 && !["and", "of", "the", "in", "to", "for", "&"].includes(w));

/** Pure. Subjects the intern typed ("Machine Learning, Cloud Computing" or one per line). */
export function parseSubjects(text: string): string[] {
  return text.split(/[\n,;]+|\s+\band\b\s+/i).map((s) => s.replace(/^[\s\-•*\d.)]+/, "").trim()).filter((s) => s.length >= 2).slice(0, 15);
}

/**
 * Dates of the rows whose subject matches one the intern named: a subject code / name contained in the row,
 * or at least two thirds of its words found there.
 */
export function matchSubjects(rows: TimetableRow[], subjects: string[]): { dates: string[]; matched: string[] } {
  const dates = new Set<string>();
  const matched = new Set<string>();
  for (const s of subjects) {
    const want = tokens(s);
    if (!want.length) continue;
    for (const r of rows) {
      const have = new Set(tokens(r.line));
      const hits = want.filter((w) => have.has(w)).length;
      if (r.line.toLowerCase().includes(s.toLowerCase()) || hits / want.length >= 2 / 3) { dates.add(r.date); matched.add(s); }
    }
  }
  return { dates: [...dates].sort(), matched: [...matched] };
}
